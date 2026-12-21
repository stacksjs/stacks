import type { ErrorReport } from '@stacksjs/types'
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { registerErrorReporter, reporters } from '@stacksjs/error-handling/reporters'
import {
  clearChannels,
  createBugHqTransport,
  isReportErrorsEnabled,
  log,
  registerTransport,
  report,
  setReportErrors,
  setScrubbing,
  withLogContext,
} from '../src/index'

/**
 * Forwarding error-level log calls to error reporters (BugHQ) via
 * `logging.reportErrors: true` and `createBugHqTransport()` (stacksjs/stacks#3728).
 */

const detach: Array<() => void> = []

function captureReports(): ErrorReport[] {
  const events: ErrorReport[] = []
  // Silence configured reporters (e.g. database error store) during unit tests.
  for (const configured of reporters()) {
    const deliver = configured.report
    configured.report = () => {}
    detach.push(() => { configured.report = deliver })
  }
  detach.push(registerErrorReporter({
    name: 'test-bughq',
    report: (event) => { events.push(event) },
  }))
  return events
}

afterEach(() => {
  for (const off of detach.splice(0)) off()
  setReportErrors(false)
  setScrubbing(true)
  clearChannels()
})

describe('reportErrors opt-in forwarding (#3728)', () => {
  it('stays opt-in by default so log.error does not report unless enabled', async () => {
    const events = captureReports()
    expect(isReportErrorsEnabled()).toBe(false)

    await log.error('payment failed', new Error('gateway timeout'))

    expect(events).toHaveLength(0)
  })

  it('forwards log.error calls carrying an Error with ambient + explicit context and label', async () => {
    const events = captureReports()
    setReportErrors(true)

    const boom = new Error('gateway timeout')
    await withLogContext({ trace_id: 'trace-42', tenant: 'acme', job: 'ambient' }, async () => {
      await log.error('payment failed', boom, { job: 'explicit', orderId: 7 })
    })

    expect(events).toHaveLength(1)
    expect(events[0]?.error).toBe(boom)
    expect(events[0]?.context).toMatchObject({
      trace_id: 'trace-42',
      tenant: 'acme',
      job: 'explicit',
      orderId: 7,
      label: 'payment failed',
    })
  })

  it('supports bare log.error(err) and embedded { error: err } objects without reporting error-less lines', async () => {
    const events = captureReports()
    log.setReportErrors(true)

    const bare = new Error('bare failure')
    const embedded = new Error('calendar sync failed')
    await log.error(bare)
    await log.error('sync failed', { error: embedded, provider: 'google' })
    await log.error('plain string error without an Error instance', { orderId: 9 })
    ;(log as typeof log & { struct: { request: (m: string, p: string, s: number, d: number) => void } }).struct.request('GET', '/explode', 500, 12)

    expect(events).toHaveLength(2)
    expect(events[0]?.error).toBe(bare)
    expect(events[0]?.context?.label).toBeUndefined()
    expect(events[1]?.error).toBe(embedded)
    expect(events[1]?.context).toMatchObject({ provider: 'google', label: 'sync failed' })
  })

  it('scrubs secrets in both Error content and context when scrubbing is on, matching report()', async () => {
    const events = captureReports()
    setReportErrors(true)
    setScrubbing(true)

    const secretErr = Object.assign(new Error('Upstream rejected Bearer super-secret-token'), {
      apiKey: 'sk_live_secret_value',
    })
    await withLogContext({ password: 'hunter2' }, async () => {
      await log.error('billing failed for Bearer another-secret', secretErr, {
        authorization: 'Bearer header-secret',
        orderId: 99,
      })
    })

    expect(events).toHaveLength(1)
    const event = events[0]!
    expect(event.error.message).not.toContain('super-secret-token')
    expect(event.error.message).toContain('[REDACTED]')
    expect((event.error as unknown as Record<string, unknown>).apiKey).toBe('[REDACTED]')

    const ctx = event.context as Record<string, unknown>
    expect(ctx.password).toBe('[REDACTED]')
    expect(ctx.authorization).toBe('[REDACTED]')
    expect(String(ctx.label)).not.toContain('another-secret')
    expect(ctx.orderId).toBe(99)
  })

  it('never reports the same Error twice when report() and log.error() are both called — even after scrubbing clones the Error', async () => {
    const events = captureReports()
    setReportErrors(true)
    setScrubbing(true)

    // 1. report() calls log.error() internally — must produce 1 event, scrubbed.
    const fromReportOnly = new Error('Failed with Bearer secret-one')
    report(fromReportOnly, { label: 'POST /checkout' })

    // 2. report() followed by an explicit log.error() for the same Error.
    const reportThenLog = new Error('Failed with Bearer secret-two')
    report(reportThenLog, { label: 'POST /checkout' })
    await log.error('checkout handler caught', reportThenLog)

    // 3. log.error() followed by report() for the same Error.
    const logThenReport = new Error('Failed with Bearer secret-three')
    await log.error('checkout handler caught', logThenReport)
    report(logThenReport, { label: 'POST /checkout' })

    // 4. Non-Error value passed to report() — internal log.error() must not duplicate it.
    report('plain string failure', { label: 'POST /checkout' })

    expect(events).toHaveLength(4)
    for (const event of events) {
      expect(event.error.message).not.toContain('secret-one')
      expect(event.error.message).not.toContain('secret-two')
      expect(event.error.message).not.toContain('secret-three')
    }
  })

  it('forwards errors emitted through log.withContext().error()', async () => {
    const events = captureReports()
    setReportErrors(true)

    const scopedErr = new Error('scoped failure')
    await log.withContext({ tenant: 'mapshq' }).error('worker failed', scopedErr, { attempt: 2 })

    expect(events).toHaveLength(1)
    expect(events[0]?.error).toBe(scopedErr)
    expect(events[0]?.context).toMatchObject({ tenant: 'mapshq', attempt: 2, label: 'worker failed' })
  })
})

describe('createBugHqTransport() (#3728)', () => {
  it('forwards error-level records to configured error reporters, ignores lower levels, and deduplicates with report() and reportErrors', async () => {
    const events = captureReports()
    setReportErrors(true)
    detach.push(registerTransport(createBugHqTransport()))

    const err = new Error('charge failed with Bearer secret-xyz')
    await log.info('informational line', err)
    await log.warn('warning line', { error: err })
    await log.error('charge failed', err, { authorization: 'Bearer tok', invoiceId: 12 })
    report(err, { label: 'billing' })

    expect(events).toHaveLength(1)
    expect(events[0]?.error.message).not.toContain('secret-xyz')
    expect(events[0]?.context).toMatchObject({ authorization: '[REDACTED]', invoiceId: 12, label: 'charge failed' })
  })

  it('works on a named log channel and flushes error reporters on channel.flush()', async () => {
    const events = captureReports()
    let flushed = 0
    detach.push(registerErrorReporter({
      name: 'flush-probe',
      report: () => {},
      flush: async () => { flushed++ },
    }))

    log.registerChannel('payments', { transport: createBugHqTransport() })
    const err = new Error('stripe 502')
    await log.channel('payments').error('charge failed', err, { provider: 'stripe' })
    await log.channel('payments').flush()

    expect(events).toHaveLength(1)
    expect(events[0]?.error).toBe(err)
    expect(events[0]?.context).toMatchObject({ provider: 'stripe', label: 'charge failed' })
    expect(flushed).toBeGreaterThanOrEqual(1)
  })

  it('optionally turns message-only error logs into events with includeMessages while still not duplicating report()', async () => {
    const events = captureReports()
    detach.push(registerTransport(createBugHqTransport({ includeMessages: true })))

    await log.error('webhook signature verification failed', { provider: 'stripe' })
    report('string reported once')

    expect(events).toHaveLength(2)
    expect(events[0]?.error.message).toContain('webhook signature verification failed')
    expect(events[1]?.error.message).toBe('string reported once')
  })
})

describe('config/logging.ts reportErrors integration (#3728)', () => {
  it('applies reportErrors: true from config/logging.ts and replays boot-time error logs scrubbed with config rules', async () => {
    const loggingSrc = new URL('../src/index.ts', import.meta.url).pathname
    const reportersSrc = new URL('../../error-handling/src/reporters.ts', import.meta.url).pathname
    const dir = await mkdtemp(join(tmpdir(), 'stacks-logging-report-errors-'))
    const script = join(dir, 'child.ts')

    await writeFile(script, `
      const READY_KEY = Symbol.for('@stacksjs/config:overridesReady')
      let land: (value: unknown) => void = () => {}
      ;(globalThis as any)[READY_KEY] = new Promise((resolve) => { land = resolve })

      const { registerErrorReporter } = await import(${JSON.stringify(reportersSrc)})
      const received: Array<{ message: string, context?: Record<string, unknown> }> = []
      registerErrorReporter({
        name: 'bughq-stub',
        report: (event) => { received.push({ message: event.error.message, context: event.context }) },
      })

      const lg = await import(${JSON.stringify(loggingSrc)})
      const { log, report } = lg

      const bootErr = new Error('boot failure')
      const alreadyReported = new Error('already reported during boot')
      await log.error('startup failed', bootErr, { diagnosis: 'private-phi', step: 'boot' })
      report(alreadyReported, { label: 'boot-report' })

      land({
        logging: {
          reportErrors: true,
          scrub: { keys: ['diagnosis'] },
        },
      })
      await lg.logger()

      const afterErr = new Error('runtime failure')
      await log.error('request failed', afterErr, { diagnosis: 'private-phi-2', step: 'runtime' })

      console.log('__RESULT__' + JSON.stringify({
        reportErrors: lg.isReportErrorsEnabled(),
        transports: lg.transports().map((t: any) => t.name),
        received,
      }))
    `)

    try {
      const child = Bun.spawn([process.execPath, 'run', script], {
        cwd: dir,
        env: { ...process.env, LOG_WRITE_TO_FILE: 'false' },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ])
      expect(code, stderr).toBe(0)
      const marker = stdout.split('__RESULT__')[1]
      expect(marker, stdout).toBeDefined()
      const parsed = JSON.parse(marker!.trim()) as {
        reportErrors: boolean
        transports: string[]
        received: Array<{ message: string, context?: Record<string, unknown> }>
      }

      expect(parsed.reportErrors).toBe(true)
      // Opting into reportErrors does not pollute the public transports() list.
      expect(parsed.transports).toEqual([])
      expect(parsed.received).toHaveLength(3)
      expect(parsed.received.map(e => e.message)).toEqual([
        'already reported during boot',
        'boot failure',
        'runtime failure',
      ])
      expect(parsed.received[1]?.context).toMatchObject({ diagnosis: '[REDACTED]', step: 'boot', label: 'startup failed' })
      expect(parsed.received[2]?.context).toMatchObject({ diagnosis: '[REDACTED]', step: 'runtime', label: 'request failed' })
    }
    finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

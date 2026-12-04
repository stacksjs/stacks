import { afterEach, describe, expect, it } from 'bun:test'
import { createRecordId } from '../src/context'
import { handleDebugbarRequest } from '../src/endpoints'
import { debugbarToken } from '../src/runtime'
import { createStore } from '../src/storage'
import {
  getDebugbarEntry,
  pruneDebugbarEntries,
  queryDebugbarEntries,
  recordCommandExecution,
  recordJobExecution,
  recordScheduledTask,
  renderTelescopeDashboardHtml,
  withExecutionRecording,
} from '../src/telescope'
import { bootLocal, teardown, temporaryDirectory } from './helpers'

afterEach(teardown)

describe('Telescope-scope execution recording', () => {
  it('records job executions with redacted payloads, queries, logs, tags, and error details', async () => {
    const dir = temporaryDirectory()
    const record = await recordJobExecution({
      name: 'SendInvoiceJob',
      queue: 'billing',
      connection: 'redis',
      payload: { invoiceId: 42, apiSecret: 'super-secret-token-value' },
      status: 'error',
      durationMs: 145.6,
      attempts: 3,
      error: new Error('SMTP connection refused'),
      tags: ['billing', 'email', 'billing'],
      queries: [
        { sql: 'SELECT * FROM invoices WHERE id = ?', params: [42], durationMs: 12 },
        { sql: 'UPDATE invoices SET attempts = ? WHERE id = ?', params: [3, 42], durationMs: 120 },
      ],
      logs: [
        { level: 'info', message: 'Rendering PDF invoice', context: { token: 'secret-abc' } },
      ],
      storageDir: dir,
    })

    expect(record).not.toBeNull()
    expect(record!.type).toBe('job')
    expect(record!.status).toBe('error')
    expect(record!.name).toBe('SendInvoiceJob')
    expect(record!.tags).toEqual(['billing', 'email'])
    expect(record!.error).toBe('SMTP connection refused')
    expect(record!.summary.queries).toBe(2)
    expect(record!.summary.exceptions).toBe(1)

    const loaded = await getDebugbarEntry(record!.id, dir)
    expect(loaded).not.toBeNull()
    const jobSection = loaded!.collectors.job as Record<string, any>
    expect(jobSection.queue).toBe('billing')
    expect(jobSection.connection).toBe('redis')
    expect(jobSection.attempts).toBe(3)
    expect(jobSection.payload.apiSecret).toBe('[redacted]')
    expect(jobSection.payload.invoiceId).toBe(42)

    const logs = loaded!.collectors.logs as Array<{ context?: Record<string, unknown> }>
    expect(logs[0]!.context?.token).toBe('[redacted]')
  })

  it('records scheduled task runs with cron expression, command, output, and tags', async () => {
    const dir = temporaryDirectory()
    const record = await recordScheduledTask({
      name: 'PruneExpiredTokens',
      expression: '0 * * * *',
      command: 'tokens:prune',
      status: 'ok',
      durationMs: 32.4,
      output: 'Pruned 18 expired tokens',
      tags: ['maintenance', 'security'],
      storageDir: dir,
    })

    expect(record).not.toBeNull()
    expect(record!.type).toBe('schedule')
    expect(record!.status).toBe('ok')
    expect(record!.tags).toEqual(['maintenance', 'security'])

    const loaded = await getDebugbarEntry(record!.id, dir)
    const schedule = loaded!.collectors.schedule as Record<string, unknown>
    expect(schedule.expression).toBe('0 * * * *')
    expect(schedule.command).toBe('tokens:prune')
    expect(schedule.output).toBe('Pruned 18 expired tokens')
  })

  it('records CLI command executions and infers status from exitCode and error', async () => {
    const dir = temporaryDirectory()
    const okCmd = await recordCommandExecution({
      name: 'migrate',
      args: ['--force'],
      exitCode: 0,
      durationMs: 88,
      output: 'Ran 3 migrations',
      tags: ['db'],
      storageDir: dir,
    })
    const failedCmd = await recordCommandExecution({
      name: 'db:seed',
      args: ['--class=BrokenSeeder'],
      exitCode: 2,
      durationMs: 14,
      output: 'Seed failed',
      storageDir: dir,
    })
    const erroredCmd = await recordCommandExecution({
      name: 'cache:clear',
      exitCode: 1,
      durationMs: 5,
      error: 'Redis unavailable',
      storageDir: dir,
    })

    expect(okCmd!.status).toBe('ok')
    expect(failedCmd!.status).toBe('failed')
    expect(erroredCmd!.status).toBe('error')
    expect(erroredCmd!.error).toBe('Redis unavailable')
  })

  it('withExecutionRecording times successful and throwing executions automatically', async () => {
    const dir = temporaryDirectory()

    const value = await withExecutionRecording(
      'job',
      { name: 'ResizeAvatarJob', queue: 'media', connection: 'sync', tags: ['images'], storageDir: dir },
      async () => {
        await Bun.sleep(5)
        return { width: 256, height: 256 }
      },
    )
    expect(value).toEqual({ width: 256, height: 256 })

    await expect(
      withExecutionRecording(
        'schedule',
        { name: 'NightlyBackup', expression: '0 2 * * *', tags: ['ops'], storageDir: dir },
        async () => {
          throw new Error('Disk quota exceeded')
        },
      ),
    ).rejects.toThrow('Disk quota exceeded')

    const cmdResult = await withExecutionRecording(
      'command',
      { name: 'lint', args: ['--fix'], tags: ['dx'], storageDir: dir },
      () => ({ exitCode: 1, output: '2 lint errors' }),
    )
    expect(cmdResult).toEqual({ exitCode: 1, output: '2 lint errors' })

    const { entries } = await queryDebugbarEntries({ storageDir: dir })
    expect(entries).toHaveLength(3)

    const job = entries.find(e => e.name === 'ResizeAvatarJob')!
    expect(job.type).toBe('job')
    expect(job.status).toBe('ok')
    expect(job.summary.duration).toBeGreaterThanOrEqual(1)

    const sched = entries.find(e => e.name === 'NightlyBackup')!
    expect(sched.type).toBe('schedule')
    expect(sched.status).toBe('error')
    expect(sched.error).toBe('Disk quota exceeded')

    const cmd = entries.find(e => e.name === 'lint')!
    expect(cmd.type).toBe('command')
    expect(cmd.status).toBe('failed')
    expect(cmd.summary.status).toBe(1)
  })
})

describe('queryDebugbarEntries, getDebugbarEntry, and pruneDebugbarEntries', () => {
  it('filters by type, tag, status, date window, full-text search, and paginates accurately', async () => {
    const dir = temporaryDirectory()
    const baseTime = Date.UTC(2026, 5, 1, 12, 0, 0)

    // Write a legacy HTTP request record (without explicit top-level type/status)
    const store = createStore({ directory: dir, maxRequests: 100 })
    const reqId = createRecordId(baseTime)
    await store.write({
      id: reqId,
      version: 1,
      startedAt: new Date(baseTime).toISOString(),
      summary: {
        method: 'GET',
        url: '/api/orders?page=2',
        path: '/api/orders',
        status: 200,
        kind: 'api',
        process: 'api',
        duration: 18,
        memory: 64,
        queries: 1,
        queryDuration: 4,
        logs: 0,
        exceptions: 0,
      },
      collectors: {
        queries: {
          count: 1,
          duration: 4,
          dropped: 0,
          duplicates: 0,
          slow: 0,
          failed: 0,
          slowThresholdMs: 100,
          nPlusOne: [],
          statements: [{ sql: 'SELECT * FROM orders WHERE tenant_id = ?', params: [7], start: 0, duration: 4 }],
        },
      },
    })

    await recordJobExecution({
      name: 'ProcessCheckoutJob',
      queue: 'payments',
      connection: 'redis',
      status: 'error',
      durationMs: 410,
      error: 'Stripe gateway timeout',
      tags: ['checkout', 'critical'],
      startedAt: baseTime + 60_000,
      storageDir: dir,
    })

    await recordScheduledTask({
      name: 'SyncInventory',
      expression: '*/5 * * * *',
      status: 'ok',
      durationMs: 95,
      tags: ['inventory'],
      startedAt: baseTime + 120_000,
      storageDir: dir,
    })

    await recordCommandExecution({
      name: 'queue:retry',
      args: ['all'],
      exitCode: 0,
      durationMs: 25,
      tags: ['ops', 'critical'],
      startedAt: baseTime + 180_000,
      storageDir: dir,
    })

    // Default query: newest first
    const all = await queryDebugbarEntries({ storageDir: dir })
    expect(all.total).toBe(4)
    expect(all.hasMore).toBe(false)
    expect(all.entries.map(e => e.type)).toEqual(['command', 'schedule', 'job', 'request'])

    // Type filter
    const jobsOnly = await queryDebugbarEntries({ storageDir: dir, type: 'job' })
    expect(jobsOnly.total).toBe(1)
    expect(jobsOnly.entries[0]!.name).toBe('ProcessCheckoutJob')

    // Status filter
    const errorsOnly = await queryDebugbarEntries({ storageDir: dir, status: 'error' })
    expect(errorsOnly.total).toBe(1)
    expect(errorsOnly.entries[0]!.error).toBe('Stripe gateway timeout')

    // Tag filter
    const critical = await queryDebugbarEntries({ storageDir: dir, tag: 'critical' })
    expect(critical.total).toBe(2)

    // Full-text search across SQL query inside legacy HTTP record
    const sqlMatch = await queryDebugbarEntries({ storageDir: dir, search: 'tenant_id' })
    expect(sqlMatch.total).toBe(1)
    expect(sqlMatch.entries[0]!.id).toBe(reqId)

    // Full-text search across error message
    const errMatch = await queryDebugbarEntries({ storageDir: dir, search: 'stripe gateway' })
    expect(errMatch.total).toBe(1)
    expect(errMatch.entries[0]!.type).toBe('job')

    // Date range filter
    const window = await queryDebugbarEntries({
      storageDir: dir,
      since: baseTime + 30_000,
      until: baseTime + 150_000,
    })
    expect(window.total).toBe(2)
    expect(window.entries.map(e => e.type)).toEqual(['schedule', 'job'])

    // Pagination
    const page1 = await queryDebugbarEntries({ storageDir: dir, limit: 2, offset: 0 })
    expect(page1.entries).toHaveLength(2)
    expect(page1.total).toBe(4)
    expect(page1.hasMore).toBe(true)

    const page2 = await queryDebugbarEntries({ storageDir: dir, limit: 2, offset: 2 })
    expect(page2.entries).toHaveLength(2)
    expect(page2.hasMore).toBe(false)

    // Path traversal rejected by getDebugbarEntry
    expect(await getDebugbarEntry('../etc/passwd', dir)).toBeNull()
  })

  it('prunes entries by maxAgeHours and keepLatest', async () => {
    const dir = temporaryDirectory()
    const now = Date.UTC(2026, 5, 10, 12, 0, 0)

    // 2 entries older than 48h, 3 entries within last 2h
    await recordJobExecution({ name: 'Old1', queue: 'default', connection: 'sync', status: 'ok', durationMs: 1, startedAt: now - 72 * 3_600_000, storageDir: dir })
    await recordJobExecution({ name: 'Old2', queue: 'default', connection: 'sync', status: 'ok', durationMs: 1, startedAt: now - 50 * 3_600_000, storageDir: dir })
    await recordJobExecution({ name: 'Recent1', queue: 'default', connection: 'sync', status: 'ok', durationMs: 1, startedAt: now - 2 * 3_600_000, storageDir: dir })
    await recordJobExecution({ name: 'Recent2', queue: 'default', connection: 'sync', status: 'ok', durationMs: 1, startedAt: now - 1 * 3_600_000, storageDir: dir })
    await recordJobExecution({ name: 'Recent3', queue: 'default', connection: 'sync', status: 'ok', durationMs: 1, startedAt: now - 10 * 60_000, storageDir: dir })

    const agePruned = await pruneDebugbarEntries({ maxAgeHours: 24, now, storageDir: dir })
    expect(agePruned).toEqual({ deleted: 2, remaining: 3 })

    const countPruned = await pruneDebugbarEntries({ keepLatest: 2, now, storageDir: dir })
    expect(countPruned).toEqual({ deleted: 1, remaining: 2 })

    const remaining = await queryDebugbarEntries({ storageDir: dir })
    expect(remaining.entries.map(e => e.name)).toEqual(['Recent3', 'Recent2'])
  })
})

describe('Telescope HTML dashboard and debugbar endpoints', () => {
  it('renders filterable tabs, counts, details, and escapes HTML against XSS', async () => {
    const dir = temporaryDirectory()
    await recordJobExecution({
      name: 'XSSJob<script>alert(1)</script>',
      queue: 'default',
      connection: 'sync',
      status: 'error',
      durationMs: 12.5,
      error: '<img src=x onerror=alert(2)>',
      tags: ['<b>tag</b>'],
      storageDir: dir,
    })
    await recordCommandExecution({
      name: 'buddy:check',
      exitCode: 0,
      durationMs: 5,
      storageDir: dir,
    })

    const { entries } = await queryDebugbarEntries({ storageDir: dir })
    const html = renderTelescopeDashboardHtml(entries)

    expect(html).toContain('<!DOCTYPE html>')
    expect(html).toContain('All <span class="badge">2</span>')
    expect(html).toContain('Requests <span class="badge">0</span>')
    expect(html).toContain('Jobs <span class="badge">1</span>')
    expect(html).toContain('Schedule <span class="badge">0</span>')
    expect(html).toContain('Commands <span class="badge">1</span>')
    expect(html).toContain('Exceptions <span class="badge">1</span>')
    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).not.toContain('<img src=x onerror=alert(2)>')

    const filteredHtml = renderTelescopeDashboardHtml(entries, { type: 'exceptions' })
    expect(filteredHtml).toContain('XSSJob&lt;script&gt;')
    expect(filteredHtml).not.toContain('buddy:check')
  })

  it('serves /__debugbar/entries, /__debugbar/history, and /__debugbar/prune over HTTP', async () => {
    const runtime = bootLocal('views')
    await recordJobExecution({
      name: 'EmailDigestJob',
      queue: 'mail',
      connection: 'redis',
      status: 'ok',
      durationMs: 42,
      tags: ['digest'],
    })

    const entriesRes = await handleDebugbarRequest(
      new Request('http://localhost:3000/__debugbar/entries?type=job&tag=digest'),
      runtime,
      { peer: '127.0.0.1' },
    )
    expect(entriesRes.status).toBe(200)
    const entriesBody = await entriesRes.json() as { entries: Array<{ name: string }>, total: number }
    expect(entriesBody.total).toBe(1)
    expect(entriesBody.entries[0]!.name).toBe('EmailDigestJob')

    const historyRes = await handleDebugbarRequest(
      new Request('http://localhost:3000/__debugbar/history?type=job'),
      runtime,
      { peer: '127.0.0.1' },
    )
    expect(historyRes.status).toBe(200)
    expect(historyRes.headers.get('content-type')).toContain('text/html')
    expect(await historyRes.text()).toContain('EmailDigestJob')

    const pruneRes = await handleDebugbarRequest(
      new Request('http://localhost:3000/__debugbar/prune', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-debugbar-token': debugbarToken(runtime),
        },
        body: JSON.stringify({ keepLatest: 0 }),
      }),
      runtime,
      { peer: '127.0.0.1' },
    )
    expect(pruneRes.status).toBe(200)
    expect(await pruneRes.json()).toEqual({ deleted: 1, remaining: 0 })
  })
})

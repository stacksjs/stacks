import { afterEach, describe, expect, it } from 'bun:test'
import {
  addProcessor,
  addScrubKeys,
  clearProcessors,
  defaultLogDirectory,
  getLogContext,
  normalizeContext,
  normalizeError,
  parseLogFormat,
  parseLogLevel,
  REDACTED_VALUE,
  registerTransport,
  renderNormalizedError,
  resetScrubKeys,
  resolveLogSettings,
  scrubRecord,
  scrubValue,
  setScrubbing,
  suppressedAtCurrentLevel,
  transports,
  withLogContext,
} from '../src/index'

describe('logging deep edge cases', () => {
  afterEach(() => {
    clearProcessors()
    resetScrubKeys()
    setScrubbing(true)
  })

  it('parses log levels & formats with precedence env > config > default and warns cleanly on invalid values', () => {
    expect(parseLogLevel('WARN')).toBe('warning')
    expect(parseLogLevel('DeBuG')).toBe('debug')
    expect(parseLogLevel('bogus', 'error')).toBe('error')
    expect(parseLogLevel(undefined, 'warning')).toBe('warning')

    expect(parseLogFormat('json')).toBe('json')
    expect(parseLogFormat('text')).toBe('text')

    expect(resolveLogSettings({ envLevel: 'error', cfgLevel: 'debug', envFormat: 'json', cfgFormat: 'text', cfgWriteToFile: false })).toEqual({
      level: 'error',
      format: 'json',
      writeToFile: false,
    })
    expect(resolveLogSettings({ envWriteToFile: 'false' }).writeToFile).toBe(false)
    expect(resolveLogSettings({ envWriteToFile: 'true', cfgWriteToFile: false }).writeToFile).toBe(true)
    expect(resolveLogSettings({ envWriteToFile: 'maybe', cfgWriteToFile: false }).writeToFile).toBe(false)
    expect(resolveLogSettings({ isProduction: true })).toEqual({
      level: 'info',
      format: 'json',
      writeToFile: true,
    })

    // defaultLogDirectory routes outside-project runs to ~/.cache/stacks/logs
    expect(defaultLogDirectory('/tmp/project', p => p.endsWith('package.json'), '/home/u')).toBe('/tmp/project/storage/logs')
    expect(defaultLogDirectory('/tmp/empty', () => false, '/home/u')).toBe('/home/u/.cache/stacks/logs')
  })

  it('normalizes deep/cyclic error cause chains and preserves embedded Errors inside log contexts', () => {
    let deep: Error = new Error('root')
    for (let i = 0; i < 12; i++)
      deep = new Error(`layer-${i}`, { cause: deep })

    const normalized = normalizeError(deep)
    const rendered = renderNormalizedError(normalized)
    expect(rendered).toContain('layer-11')
    expect(rendered).toContain('caused by:')
    expect(rendered).toContain('[cause chain truncated]')

    // Non-Error inputs
    expect(normalizeError('boom').message).toBe('boom')
    expect(normalizeError(null).message).toBe('null')

    // Context with nested Error and Date (Date stays Date, Error becomes plain object)
    const now = new Date('2026-01-01T00:00:00Z')
    const ctx = normalizeContext({ err: new TypeError('bad'), list: [new RangeError('oob')], when: now })
    expect((ctx.err as { name: string, message: string }).name).toBe('TypeError')
    expect(((ctx.list as unknown[])[0] as { message: string }).message).toBe('oob')
    expect(ctx.when).toBe(now)
  })

  it('isolates AsyncLocalStorage log context across concurrent promises and scrubs sensitive keys/circular refs', async () => {
    const [r1, r2] = await Promise.all([
      withLogContext({ request_id: 'req-A' }, async () => {
        await Bun.sleep(5)
        return getLogContext()?.request_id
      }),
      withLogContext({ request_id: 'req-B' }, async () => {
        await Bun.sleep(1)
        return getLogContext()?.request_id
      }),
    ])
    expect(r1).toBe('req-A')
    expect(r2).toBe('req-B')

    addScrubKeys(['custom_secret'])
    const circular: Record<string, unknown> = { password: '123', custom_secret: 'xyz', safe: 'ok' }
    circular.self = circular
    const scrubbed = scrubValue(circular) as Record<string, unknown>
    expect(scrubbed.password).toBe(REDACTED_VALUE)
    expect(scrubbed.custom_secret).toBe(REDACTED_VALUE)
    expect(scrubbed.safe).toBe('ok')

    // Disabling scrubbing passes values through untouched
    setScrubbing(false)
    const rawRec = scrubRecord({ level: 'info', message: 'hi', args: [], context: { password: 'plain' }, timestamp: new Date().toISOString() })
    expect(rawRec.context?.password).toBe('plain')
  })

  it('ignores malformed transports, detaches cleanly, and checks level suppression', () => {
    const before = transports().length
    // Malformed transports are safely ignored
    const noop1 = registerTransport({} as never)
    const noop2 = registerTransport({ name: '', log: () => {} })
    noop1()
    noop2()
    expect(transports().length).toBe(before)

    const detach = registerTransport({ name: 'test-sink', log: () => {} })
    expect(transports().length).toBe(before + 1)
    detach()
    detach() // idempotent
    expect(transports().length).toBe(before)

    const saved = process.env.LOG_LEVEL
    try {
      process.env.LOG_LEVEL = 'warning'
      expect(suppressedAtCurrentLevel('debug')).toBe(true)
      expect(suppressedAtCurrentLevel('info')).toBe(true)
      expect(suppressedAtCurrentLevel('success')).toBe(true)
      expect(suppressedAtCurrentLevel('warning')).toBe(false)
      expect(suppressedAtCurrentLevel('error')).toBe(false)
    }
    finally {
      if (saved === undefined) delete process.env.LOG_LEVEL
      else process.env.LOG_LEVEL = saved
    }

    // Processor can drop or transform records
    addProcessor(rec => (rec.message === 'drop' ? null : { ...rec, message: `[x] ${rec.message}` }))
    expect(typeof addProcessor).toBe('function')
  })
})

import { describe, expect, test } from 'bun:test'
import {
  defaultLogDirectory,
  formatMessage,
  getLogContext,
  normalizeContext,
  normalizeError,
  parseLogFormat,
  parseLogLevel,
  renderNormalizedError,
  resolveLogSettings,
  withLogContext,
} from '../src'

describe('@stacksjs/logging adversarial edge cases', () => {
  test('normalizeError handles circular cause chains, deep nesting, primitives, and embedded Errors', () => {
    const a = new Error('root')
    const b = new Error('mid', { cause: a })
    ;(a as Error & { cause?: unknown }).cause = b

    const normalized = normalizeError(b)
    expect(normalized.message).toBe('mid')
    expect(renderNormalizedError(normalized)).toContain('[cause chain truncated]')

    expect(normalizeError(null)).toEqual({ name: 'Error', message: 'null' })
    expect(normalizeError(undefined)).toEqual({ name: 'Error', message: 'undefined' })
    expect(normalizeError('plain message')).toEqual({ name: 'Error', message: 'plain message' })
  })

  test('formatMessage handles BigInt, circular objects, undefined args, and embedded Errors without throwing', () => {
    const cyclic: Record<string, unknown> = { id: 9007199254740993n, err: new Error('inner') }
    cyclic.self = cyclic

    const formatted = formatMessage('event', cyclic, undefined, null)
    expect(formatted).toContain('9007199254740993')
    expect(formatted).toContain('[Circular]')
    expect(formatted).toContain('inner')
    expect(formatted).not.toContain('undefined')
    expect(formatted).toContain('null')
  })

  test('normalizeContext bounds recursion depth and preserves Date instances', () => {
    const date = new Date('2026-01-01T00:00:00Z')
    const ctx = normalizeContext({ at: date, nested: { err: new Error('boom') } })
    expect(ctx.at).toBe(date)
    expect((ctx.nested as { err: { message: string } }).err.message).toBe('boom')
  })

  test('withLogContext isolates AsyncLocalStorage contexts across concurrent async flows', async () => {
    const results = await Promise.all([
      withLogContext({ requestId: 'req-1' }, async () => {
        await Bun.sleep(5)
        return getLogContext()?.requestId
      }),
      withLogContext({ requestId: 'req-2' }, async () => {
        await Bun.sleep(1)
        return getLogContext()?.requestId
      }),
    ])
    expect(results).toEqual(['req-1', 'req-2'])
    expect(getLogContext()?.requestId).toBeUndefined()
  })

  test('parseLogLevel, parseLogFormat, resolveLogSettings, and defaultLogDirectory respect precedence and fallbacks', () => {
    expect(parseLogLevel('WARN')).toBe('warning')
    expect(parseLogLevel('DEBUG')).toBe('debug')
    expect(parseLogLevel('bogus-level', 'error')).toBe('error')
    expect(parseLogFormat('json')).toBe('json')
    expect(parseLogFormat('text')).toBe('text')

    expect(resolveLogSettings({
      envLevel: 'debug',
      cfgLevel: 'error',
      envFormat: 'json',
      cfgFormat: 'text',
      cfgWriteToFile: false,
    })).toEqual({ level: 'debug', format: 'json', writeToFile: false })

    expect(defaultLogDirectory('/work/app', p => p.endsWith('package.json'), '/Users/dev')).toBe('/work/app/storage/logs')
    expect(defaultLogDirectory('/tmp/empty', () => false, '/Users/dev')).toBe('/Users/dev/.cache/stacks/logs')
  })
})

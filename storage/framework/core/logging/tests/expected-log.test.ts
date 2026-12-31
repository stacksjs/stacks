import { describe, expect, test } from 'bun:test'
import { log, registerTransport } from '../src'
import { expectLog } from '../src/testing'

describe('expectLog', () => {
  test('matches only the specified level and exact message and preserves the result', async () => {
    const seen: string[] = []
    const detach = registerTransport({
      name: 'expected-log-test',
      log(record) {
        if (record.message.startsWith('fixture:'))
          seen.push(record.message)
      },
    })

    try {
      const result = await expectLog('warn', 'fixture: retry', async () => {
        await log.warn('fixture: retry', { attempt: 1 })
        await log.warning('fixture: retry')
        await log.info('fixture: retry')
        await expectLog('warn', 'fixture: retry elsewhere', async () => {
          await log.warn('fixture: retry elsewhere')
          await log.warn('fixture: retry')
        })
        return 41
      }, 3)
      expect(result).toBe(41)
      expect(seen).toEqual(['fixture: retry'])
    }
    finally {
      detach()
    }
  })

  test('checks counts, keeps concurrent scopes independent and preserves exceptions', async () => {
    await Promise.all([1, 2].map(count => expectLog('error', 'offline', async () => {
      await Bun.sleep(1)
      for (let i = 0; i < count; i++)
        await log.error('offline', new Error('provider unavailable'))
    }, count)))
    await expect(expectLog('error', 'absent', () => {})).rejects.toThrow('received 0')
    await expect(expectLog('warn', 'retry', async () => {
      await log.warn('retry')
      await log.warn('retry')
    })).rejects.toThrow('received 2')
    await expect(expectLog('warn', 'invalid', () => {}, 0)).rejects.toThrow(RangeError)
    const failure = new Error('test operation failed')
    await expect(expectLog('error', 'unused', () => { throw failure })).rejects.toBe(failure)
  })
})

import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'

/** What the next `runAction` answers. */
let answer: { isErr: boolean, error?: Error } = { isErr: false }
const ran: string[] = []
const runAction = async (action: string) => {
  ran.push(action)
  return answer
}

const helpers = await import('../src/helpers')
const original = { ...helpers }
mock.module('../src/helpers', () => ({ ...original, runAction }))
afterAll(() => { mock.module('../src/helpers', () => original) })

const dev = await import('../src/dev/index')
const { makeQueueTable } = await import('../src/make')

const runners = Object.entries(dev).filter((entry): entry is [string, (options: object) => Promise<void>] => typeof entry[1] === 'function')

describe('an action that failed', () => {
  beforeEach(() => { ran.length = 0 })

  test('is a failure of the dev server command that ran it', async () => {
    expect(runners.length).toBeGreaterThan(8)
    answer = { isErr: true, error: new Error('port in use') }
    for (const [name, run] of runners)
      await expect(run({}), name).rejects.toThrow('port in use')
  })

  test('is not one when the dev server was stopped', async () => {
    for (const signal of ['SIGINT', 'SIGTERM']) {
      answer = { isErr: true, error: new Error(`Command terminated by ${signal}: bun dev/api.ts`) }
      for (const [, run] of runners)
        await run({})
    }
  })

  test('fails `make:queue-table`', async () => {
    answer = { isErr: true, error: new Error('no database') }
    await expect(makeQueueTable()).rejects.toThrow('no database')
    expect(ran).toEqual(['queue/table'])
    answer = { isErr: false }
    await makeQueueTable()
  })
})

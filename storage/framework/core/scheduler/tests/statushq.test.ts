import { afterEach, describe, expect, test } from 'bun:test'
import { Schedule } from '../src/schedule'

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

afterEach(async () => {
  Schedule.setFetch(null)
  await Schedule.gracefulShutdown()
})

describe('Schedule.pingStatusHq()', () => {
  test('pings start, ok, and fail endpoints around task execution', async () => {
    const urls: string[] = []
    Schedule.setFetch((async (input: string | URL | Request) => {
      urls.push(String(input))
      return new Response('ok', { status: 200 })
    }) as typeof fetch)

    new Schedule(async () => {})
      .withName('statushq-ok-task')
      .daily()
      .pingStatusHq('cron_tok', { baseUrl: 'https://statushq.test/' })

    await flushMicrotasks()
    await Schedule.runNow('statushq-ok-task')
    expect(urls).toEqual([
      'https://statushq.test/ping/cron_tok/start',
      'https://statushq.test/ping/cron_tok',
    ])

    urls.length = 0
    new Schedule(async () => {
      throw new Error('boom')
    })
      .withName('statushq-fail-task')
      .daily()
      .pingStatusHq('cron_tok', { baseUrl: 'https://statushq.test' })

    await flushMicrotasks()
    await Schedule.runNow('statushq-fail-task').catch(() => {})
    expect(urls).toEqual([
      'https://statushq.test/ping/cron_tok/start',
      'https://statushq.test/ping/cron_tok/fail',
    ])
  })

  test('is a safe no-op when the token is empty or undefined', async () => {
    const urls: string[] = []
    Schedule.setFetch((async (input: string | URL | Request) => {
      urls.push(String(input))
      return new Response('ok', { status: 200 })
    }) as typeof fetch)

    new Schedule(async () => {})
      .withName('statushq-noop-task')
      .daily()
      .pingStatusHq(undefined)
      .pingStatusHq('   ')

    await flushMicrotasks()
    await Schedule.runNow('statushq-noop-task')
    expect(urls).toEqual([])
  })
})

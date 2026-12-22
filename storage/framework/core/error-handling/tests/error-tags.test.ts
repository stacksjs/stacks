import type { ErrorReport } from '@stacksjs/types'
import { AsyncLocalStorage } from 'node:async_hooks'
import { afterEach, describe, expect, test } from 'bun:test'
import { createBugHqReporter } from '../src/bughq'
import { captureError, errorTags, registerErrorReporter, setErrorTag } from '../src/reporters'

// The router's request storage, under the same process-global key it uses.
const requests = ((globalThis as Record<symbol, unknown>)[Symbol.for('stacks.router.requestStorage')] ??= new AsyncLocalStorage<object>()) as AsyncLocalStorage<object>
const originalFetch = globalThis.fetch

let detachers: Array<() => void> = []

afterEach(() => {
  for (const detach of detachers) detach()
  detachers = []
  globalThis.fetch = originalFetch
})

function collect(): ErrorReport[] {
  const reports: ErrorReport[] = []
  detachers.push(registerErrorReporter({ name: 'tags-test', report: event => reports.push(event) }))
  return reports
}

describe('request error tags (stacksjs/stacks#3716)', () => {
  test('does nothing outside a request', () => {
    expect(setErrorTag('team', '42')).toBe(false)
    expect(errorTags()).toBeUndefined()
  })

  test('adds the request\'s tags to what it reports, with explicit context tags winning', () => {
    const reports = collect()
    requests.run({}, () => {
      expect(setErrorTag('team', 42)).toBe(true)
      setErrorTag('plan', 'pro')
      captureError(new Error('first'), { requestId: 'r1' })
      captureError(new Error('second'), { tags: { plan: 'free' } })
    })
    expect(reports.map(r => r.context)).toEqual([
      { requestId: 'r1', tags: { team: '42', plan: 'pro' } },
      { tags: { team: '42', plan: 'free' } },
    ])
  })

  test('keeps one request\'s tags from another running at the same time', async () => {
    const reports = collect()
    const serve = (team: string, wait: number) => requests.run({}, async () => {
      setErrorTag('team', team)
      await Bun.sleep(wait)
      captureError(new Error(`from ${team}`))
    })
    await Promise.all([serve('a', 10), serve('b', 1)])
    const byMessage = Object.fromEntries(reports.map(r => [r.error.message, r.context?.tags]))
    expect(byMessage).toEqual({ 'from a': { team: 'a' }, 'from b': { team: 'b' } })
  })

  test('refuses an odd key and cuts a long value', () => {
    requests.run({}, () => {
      expect(setErrorTag('team id', '1')).toBe(false)
      expect(setErrorTag('', '1')).toBe(false)
      setErrorTag('note', 'x'.repeat(300))
      expect(errorTags()?.note).toHaveLength(200)
    })
  })

  test('the BugHQ reporter sends context tags as event tags, not as extra', async () => {
    const bodies: Array<Record<string, unknown>> = []
    globalThis.fetch = Object.assign(async (_input: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)))
      return new Response(null, { status: 201 })
    }, originalFetch)
    const reporter = createBugHqReporter({ key: 'bughq_test', environment: 'production', maxRetries: 0, dedupeMs: 0 })!

    reporter.report({ error: new Error('tagged'), context: { requestId: 'r1', tags: { team: '42' } } })
    reporter.report({ error: new Error('untagged'), context: { requestId: 'r2' } })
    await reporter.flush?.()

    expect(bodies).toHaveLength(2)
    expect(bodies[0]).toMatchObject({ message: 'tagged', tags: { team: '42' }, extra: { requestId: 'r1' } })
    expect((bodies[0]?.extra as Record<string, unknown>).tags).toBeUndefined()
    expect(bodies[1]?.message).toBe('untagged')
    expect(bodies[1]?.tags).toBeUndefined()
  })
})

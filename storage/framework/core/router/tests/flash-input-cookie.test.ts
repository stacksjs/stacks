import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'
import { log } from '@stacksjs/logging/runtime'
import { createStacksRouter, redirect } from '../src'

const COOKIE = '_stacks_old_input='
const warn = spyOn(log, 'warn').mockImplementation(() => {})
afterEach(() => warn.mockClear())
afterAll(() => warn.mockRestore())

function flashed(response: Response): Record<string, unknown> {
  const cookie = response.headers.getSetCookie().find(value => value.startsWith(COOKIE))!
  expect(cookie.length).toBeLessThan(4096)
  return JSON.parse(decodeURIComponent(cookie.slice(COOKIE.length, cookie.indexOf(';'))))
}

async function flashInput(body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const router = createStacksRouter({ autoDiscoverRoutes: false })
  router.post('/form', (req: any) => {
    req.flashInput()
    return new Response(null, { status: 303, headers: { Location: '/form' } })
  }).skipCsrf()
  return flashed(await router.handleRequest(new Request('http://localhost/form', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })))
}

describe('the flashed input cookie', () => {
  test('holds no secret, however the field is spelled', async () => {
    expect(await flashInput({ email: 'ada@example.test', newPassword: 'a', _token: 'b', api_key: 'c', cardNumber: 'd' })).toEqual({ email: 'ada@example.test' })
    expect(flashed(redirect('/form').withInput({ email: 'ada@example.test', newPassword: 'a', user: { otp: '1', name: 'Ada' } }))).toEqual({ email: 'ada@example.test', user: { name: 'Ada' } })
  })

  test('leaves out the longest answers, and says so, rather than being dropped by the browser', async () => {
    expect(await flashInput({ email: 'ada@example.test', bio: 'x'.repeat(5000) })).toEqual({ email: 'ada@example.test' })
    expect(warn.mock.calls.flat().join()).toContain('will not have: bio')
    expect(flashed(redirect('/form').withInput({ title: 'Hello', body: 'é'.repeat(1000) }))).toEqual({ title: 'Hello' })
  })

  test('warns about any other flash cookie a browser would drop', () => {
    redirect('/form').with('status', 'saved')
    expect(warn).not.toHaveBeenCalled()
    redirect('/form').with('report', 'x'.repeat(5000))
    expect(warn.mock.calls.flat().join()).toContain('_stacks_flash')
  })
})

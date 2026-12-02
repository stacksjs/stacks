import { afterAll, describe, expect, mock, test } from 'bun:test'

/**
 * stacksjs/stacks#3577: the verification link the framework mails,
 * `/verify-email/{id}/{token}`, was served by no route. It is mounted now, the
 * resend endpoint needs a signed-in user and is rate limited, and a browser
 * following the link lands on a page rather than a page of JSON.
 */

const actualAuth = { ...await import('@stacksjs/auth') }
const verified: Array<[number, string]> = []
mock.module('@stacksjs/auth', () => ({
  ...actualAuth,
  verifyEmail: async (id: number, token: string) => {
    verified.push([id, token])
    return token === 'good' ? { success: true, message: 'ok' } : { success: false, message: 'Invalid or expired verification link.' }
  },
}))
afterAll(() => mock.module('@stacksjs/auth', () => actualAuth))

const { default: VerifyEmailAction } = await import('../../../defaults/app/Actions/Auth/VerifyEmailAction')

function request(id: string, token: string, accept: string): any {
  return {
    headers: new Headers({ accept }),
    getParamAsInt: (name: string) => (name === 'id' ? Number(id) : undefined),
    getParam: (name: string) => (name === 'token' ? token : undefined),
  }
}

describe('the verification routes', () => {
  test('are mounted at the link the email carries, and resending needs auth', async () => {
    const { listRegisteredRoutes } = await import('@stacksjs/router')
    await import('../../../defaults/routes/auth')
    const routes = listRegisteredRoutes()
    const verify = routes.find(r => r.method === 'GET' && r.path === '/verify-email/{id}/{token}')
    const resend = routes.find(r => r.method === 'POST' && r.path === '/email/verification-notification')
    expect(verify?.handler).toBe('Actions/Auth/VerifyEmailAction')
    expect(resend?.handler).toBe('Actions/Auth/ResendVerificationAction')
    expect(resend?.middleware).toContain('auth')
  })
})

describe('VerifyEmailAction', () => {
  test('sends a browser to the landing page with the outcome', async () => {
    const ok = await VerifyEmailAction.handle(request('7', 'good', 'text/html,application/xhtml+xml')) as Response
    expect(ok.status).toBe(303)
    expect(ok.headers.get('location')).toBe('/?verified=1')

    const bad = await VerifyEmailAction.handle(request('7', 'bad', 'text/html')) as Response
    expect(bad.headers.get('location')).toBe('/?verified=0&reason=invalid')
    expect(verified).toEqual([[7, 'good'], [7, 'bad']])
  })

  test('answers an API caller with JSON', async () => {
    const ok = await VerifyEmailAction.handle(request('7', 'good', 'application/json')) as Response
    expect(await ok.json()).toEqual({ success: true, message: 'Email verified successfully.' })
    const bad = await VerifyEmailAction.handle(request('7', 'bad', 'application/json')) as Response
    expect(bad.status).toBe(422)
  })
})

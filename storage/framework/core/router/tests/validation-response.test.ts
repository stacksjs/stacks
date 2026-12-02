/**
 * stacksjs/stacks#3588. A failed `validations:` block always answered with the
 * framework's 422 envelope, so an API with its own error contract (MapsHQ's
 * `/v1` answers every error as problem+json, status 400) could not use
 * `validations:` at all and parsed its parameters in `handle()` instead.
 *
 * An action, a route group or the app can now render the failure; the default
 * is unchanged.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation/runtime'
import { createStacksRouter, setValidationResponse } from '../src/stacks-router'
import type { ValidationResponder } from '../src/stacks-router'

const problem: ValidationResponder = (errors) => {
  const [param, [detail] = []] = Object.entries(errors)[0] ?? []
  return new Response(
    JSON.stringify({ type: 'about:blank', title: 'Invalid parameter', status: 400, code: 'invalid_parameter', param, detail }),
    { status: 400, headers: { 'content-type': 'application/problem+json' } },
  )
}

function suggest(options: { validationResponse?: ValidationResponder } = {}) {
  return new Action({
    name: 'Suggest',
    method: 'GET',
    validations: { q: { rule: schema.string().min(2).required() } },
    handle: () => ({ ok: true }),
    ...options,
  })
}

function get(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost${path}`, { headers: { accept: 'application/json', ...headers } })
}

afterEach(() => setValidationResponse(undefined))

describe('a failed validations block', () => {
  it('answers with the framework envelope by default', async () => {
    const stacks = createStacksRouter()
    stacks.get('/v1/suggest', suggest() as any)
    const res = await stacks.bunRouter.handleRequest(get('/v1/suggest?q=a'))

    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ success: false, message: 'Validation failed', errors: { q: expect.any(Array) } })
  })

  it('answers with the action\'s own renderer, status included', async () => {
    const stacks = createStacksRouter()
    stacks.get('/v1/suggest', suggest({ validationResponse: problem }) as any)
    const res = await stacks.bunRouter.handleRequest(get('/v1/suggest?q=a'))

    expect(res.status).toBe(400)
    expect(res.headers.get('content-type')).toBe('application/problem+json')
    expect(await res.json()).toMatchObject({ code: 'invalid_parameter', param: 'q', status: 400 })
  })

  it('answers with the route group\'s renderer for every route in it, and not outside it', async () => {
    const stacks = createStacksRouter()
    stacks.group({ prefix: '/v1', validationResponse: problem }, () => {
      stacks.get('/suggest', suggest() as any)
    })
    stacks.get('/internal/suggest', suggest() as any)

    const inside = await stacks.bunRouter.handleRequest(get('/v1/suggest?q=a'))
    expect(inside.status).toBe(400)
    expect(await inside.json()).toMatchObject({ code: 'invalid_parameter', param: 'q' })

    const outside = await stacks.bunRouter.handleRequest(get('/internal/suggest?q=a'))
    expect(outside.status).toBe(422)
  })

  it('lets the action\'s renderer win over the group\'s, and the group\'s over the app\'s', async () => {
    setValidationResponse(errors => Response.json({ app: Object.keys(errors) }, { status: 418 }))
    const own: ValidationResponder = () => new Response('own', { status: 409 })
    const stacks = createStacksRouter()
    stacks.group({ prefix: '/v1', validationResponse: problem }, () => {
      stacks.get('/own', suggest({ validationResponse: own }) as any)
      stacks.get('/group', suggest() as any)
    })
    stacks.get('/app', suggest() as any)

    expect((await stacks.bunRouter.handleRequest(get('/v1/own?q=a'))).status).toBe(409)
    expect((await stacks.bunRouter.handleRequest(get('/v1/group?q=a'))).status).toBe(400)
    const app = await stacks.bunRouter.handleRequest(get('/app?q=a'))
    expect(app.status).toBe(418)
    expect(await app.json()).toMatchObject({ app: ['q'] })
  })

  it('still lets a valid request through to handle()', async () => {
    const stacks = createStacksRouter()
    stacks.get('/v1/suggest', suggest({ validationResponse: problem }) as any)
    const res = await stacks.bunRouter.handleRequest(get('/v1/suggest?q=berlin'))

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })

  it('keeps the precognition 422 a precognition client expects', async () => {
    const stacks = createStacksRouter()
    stacks.get('/v1/suggest', suggest({ validationResponse: problem }) as any)
    const res = await stacks.bunRouter.handleRequest(get('/v1/suggest?q=a', { 'Precognition': 'true' }))

    expect(res.status).toBe(422)
  })
})

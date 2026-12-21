import { describe, expect, it } from 'bun:test'
import { Action } from '@stacksjs/actions/runtime'
import { createStacksRouter, Middleware, response } from '../src'

describe('inferred request typing (no manual type annotations needed)', () => {
  it('infers Stacks request macros on inline route handlers without typing request', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })

    router.get('/search', async (request) => {
      const user = await request.user()
      const q = request.string('q').trim().toLowerCase()
      const priority = request.string('priority').trim().toLowerCase()
      const limit = Math.max(1, Math.min(50, request.integer('limit', 25)))
      const archived = request.boolean('archived', false)
      const raw = request.get<string>('q', '')

      return response.json({
        authenticated: Boolean(user),
        q,
        priority,
        limit,
        archived,
        raw,
        expectsJson: request.expectsJson(),
      })
    })

    router.get('/cards/{id}', async (request) => {
      const id: string = request.params.id
      const numId: number | null = request.getParamAsInt('id')
      return response.json({ id, numId })
    })

    router.fallback(async (request) => {
      return response.json({ fallback: true, path: request.url, hasQuery: request.has('q') }, 404)
    })

    const searchRes = await router.handleRequest(new Request('http://localhost/search?q=Bug&priority=High&limit=10'))
    expect(searchRes.status).toBe(200)
    expect(await searchRes.json()).toEqual({
      authenticated: false,
      q: 'bug',
      priority: 'high',
      limit: 10,
      archived: false,
      raw: 'Bug',
      expectsJson: false,
    })

    const cardRes = await router.handleRequest(new Request('http://localhost/cards/42'))
    expect(cardRes.status).toBe(200)
    expect(await cardRes.json()).toEqual({ id: '42', numId: 42 })

    const fallbackRes = await router.handleRequest(new Request('http://localhost/unknown?q=1'))
    expect(fallbackRes.status).toBe(404)
    expect(await fallbackRes.json()).toMatchObject({ fallback: true, path: 'http://localhost/unknown?q=1', hasQuery: true })
  })

  it('infers Stacks request macros on Action.handle(request) without typing request', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })

    const SearchAction = new Action({
      name: 'SearchAction',
      method: 'GET',

      async handle(request) {
        const user = await request.user()
        const q = request.string('q').trim().toLowerCase()
        const limit = request.integer('limit', 25)
        const priority = request.get('priority', 'medium')
        const expectsJson = request.expectsJson()
        const body = request.getJsonBody()
        const canRead = await request.tokenCan('read')

        return response.json({
          authenticated: Boolean(user),
          q,
          limit,
          priority,
          expectsJson,
          hasBodyKeys: Object.keys(body).length > 0,
          canRead,
        })
      },
    })

    router.get('/action-search', SearchAction)

    const res = await router.handleRequest(new Request('http://localhost/action-search?q=Launch&limit=15&priority=urgent'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      authenticated: false,
      q: 'launch',
      limit: 15,
      priority: 'urgent',
      expectsJson: false,
      hasBodyKeys: false,
      canRead: false,
    })
  })

  it('infers Stacks request macros on Middleware.handle(request) without typing request', async () => {
    const seen: { q?: string, expectsJson?: boolean, hasUser?: boolean } = {}
    const mw = new Middleware({
      name: 'AuditRequest',
      async handle(request) {
        const user = await request.user()
        seen.q = request.string('q')
        seen.expectsJson = request.expectsJson()
        seen.hasUser = Boolean(user)
      },
    })

    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    router.use(mw.toRouterHandler())
    router.get('/mw-check', () => response.json({ ok: true }))

    const res = await router.handleRequest(new Request('http://localhost/mw-check?q=hello', {
      headers: { Accept: 'application/json' },
    }))
    expect(res.status).toBe(200)
    expect(seen).toEqual({ q: 'hello', expectsJson: true, hasUser: false })
  })
})

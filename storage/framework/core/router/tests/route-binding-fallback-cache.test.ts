import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearRouteCache,
  clearRouteModelBindings,
  createStacksRouter,
  hasRouteCache,
  readRouteCache,
  serializeRouteManifest,
  writeRouteCache,
} from '../src'

interface TestUser {
  id: number
  name: string
}

interface TestPost {
  id: number
  slug: string
  user_id: number
  title: string
  deleted_at?: string | null
}

const USERS: TestUser[] = [
  { id: 1, name: 'Alice' },
  { id: 2, name: 'Bob' },
]

const POSTS: TestPost[] = [
  { id: 10, slug: 'hello-world', user_id: 1, title: 'Hello World', deleted_at: null },
  { id: 11, slug: 'bobs-post', user_id: 2, title: 'Bob Post', deleted_at: null },
  { id: 12, slug: 'archived-post', user_id: 1, title: 'Archived', deleted_at: '2026-01-01T00:00:00Z' },
]

beforeEach(() => {
  clearRouteModelBindings()
})

afterEach(() => {
  clearRouteModelBindings()
})

describe('Route Model Binding in StacksRouter', () => {
  it('resolves custom column keys like /posts/{post:slug}, attaches boundModels & getModel(), and preserves params.post', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    let seenColumn: string | undefined

    router.model('post', (value, ctx) => {
      seenColumn = ctx.column
      const col = ctx.column ?? 'id'
      if (col === 'slug')
        return POSTS.find(p => p.slug === value) ?? null
      return POSTS.find(p => String(p.id) === value) ?? null
    })

    router.get('/posts/{post:slug}', (req) => {
      const post = req.getModel<TestPost>('post')
      return Response.json({
        rawParam: req.params.post,
        bound: req.boundModels?.post,
        title: post?.title,
      })
    })

    const res = await router.handleRequest(new Request('http://localhost/posts/hello-world'))
    expect(res.status).toBe(200)
    expect(seenColumn).toBe('slug')
    expect(await res.json()).toEqual({
      rawParam: 'hello-world',
      bound: POSTS[0],
      title: 'Hello World',
    })

    const missing = await router.handleRequest(new Request('http://localhost/posts/does-not-exist'))
    expect(missing.status).toBe(404)
  })

  it('supports duck-typed ORM model objects passed to route.model() and custom resolvers via route.bind()', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })

    const PostModel = {
      find: (id: unknown) => POSTS.find(p => p.id === Number(id)) ?? null,
      where: (col: string, val: unknown) => ({
        first: () => POSTS.find(p => String((p as unknown as Record<string, unknown>)[col]) === String(val)) ?? null,
      }),
    }

    router.model('post', PostModel)
    router.bind('user', value => USERS.find(u => u.id === Number(value)) ?? null)

    router.get('/by-id/{post}', req => Response.json({ id: req.getModel<TestPost>('post')?.id }))
    router.get('/by-slug/{post:slug}', req => Response.json({ slug: req.getModel<TestPost>('post')?.slug }))
    router.get('/users/{user}', req => Response.json({ name: req.getModel<TestUser>('user')?.name }))

    expect(await (await router.handleRequest(new Request('http://localhost/by-id/10'))).json()).toEqual({ id: 10 })
    expect(await (await router.handleRequest(new Request('http://localhost/by-slug/bobs-post'))).json()).toEqual({ slug: 'bobs-post' })
    expect(await (await router.handleRequest(new Request('http://localhost/users/2'))).json()).toEqual({ name: 'Bob' })
  })

  it('enforces .scopeBindings() and respects .withoutScopedBindings()', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })

    router.model('user', value => USERS.find(u => u.id === Number(value)) ?? null)
    router.model('post', (value, ctx) => {
      if (ctx.column === 'slug')
        return POSTS.find(p => p.slug === value) ?? null
      return POSTS.find(p => p.id === Number(value)) ?? null
    })

    // Explicit `.scopeBindings()` on standard `{id}` params
    router.get('/users/{user}/posts/{post}', (req) => {
      return Response.json({
        user: req.getModel<TestUser>('user')?.name,
        post: req.getModel<TestPost>('post')?.title,
      })
    }).scopeBindings()

    // Custom key `{post:slug}` implicitly scopes unless `.withoutScopedBindings()` is called
    router.get('/implicit/{user}/posts/{post:slug}', (req) => {
      return Response.json({ post: req.getModel<TestPost>('post')?.title })
    })

    router.get('/unscoped/{user}/posts/{post:slug}', (req) => {
      return Response.json({ post: req.getModel<TestPost>('post')?.title })
    }).withoutScopedBindings()

    // User 1 owns Post 10 -> 200
    const okRes = await router.handleRequest(new Request('http://localhost/users/1/posts/10'))
    expect(okRes.status).toBe(200)
    expect(await okRes.json()).toEqual({ user: 'Alice', post: 'Hello World' })

    // User 1 does NOT own Post 11 (belongs to User 2) -> 404
    const mismatchRes = await router.handleRequest(new Request('http://localhost/users/1/posts/11'))
    expect(mismatchRes.status).toBe(404)

    // Implicit scoping rejects mismatched child with custom column key
    const implicitMismatch = await router.handleRequest(new Request('http://localhost/implicit/1/posts/bobs-post'))
    expect(implicitMismatch.status).toBe(404)

    // `.withoutScopedBindings()` opts out and succeeds
    const unscopedRes = await router.handleRequest(new Request('http://localhost/unscoped/1/posts/bobs-post'))
    expect(unscopedRes.status).toBe(200)
    expect(await unscopedRes.json()).toEqual({ post: 'Bob Post' })
  })

  it('excludes soft-deleted models by default and includes them with .withTrashed()', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
    let sawWithTrashed: boolean | undefined

    router.model('post', (value, ctx) => {
      sawWithTrashed = ctx.withTrashed
      return POSTS.find(p => p.slug === value) ?? null
    })

    router.get('/posts/{post:slug}', req => Response.json({ title: req.getModel<TestPost>('post')?.title }))
    router.get('/admin/posts/{post:slug}', req => Response.json({ title: req.getModel<TestPost>('post')?.title })).withTrashed()

    // Soft-deleted post returns 404 on normal route
    const notFound = await router.handleRequest(new Request('http://localhost/posts/archived-post'))
    expect(notFound.status).toBe(404)

    // Same soft-deleted post resolves when `.withTrashed()` is enabled
    const found = await router.handleRequest(new Request('http://localhost/admin/posts/archived-post'))
    expect(found.status).toBe(200)
    expect(sawWithTrashed).toBe(true)
    expect(await found.json()).toEqual({ title: 'Archived' })
  })
})

describe('route.fallback()', () => {
  it('invokes fallback handler for unmatched routes while leaving matched routes untouched', async () => {
    const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })

    router.get('/known', () => Response.json({ matched: true }))
    router.fallback((req) => {
      return Response.json({ fallback: true, path: new URL(req.url).pathname }, { status: 404 })
    })

    const matched = await router.handleRequest(new Request('http://localhost/known'))
    expect(matched.status).toBe(200)
    expect(await matched.json()).toEqual({ matched: true })

    const unmatched = await router.handleRequest(new Request('http://localhost/does/not/exist'))
    expect(unmatched.status).toBe(404)
    expect(await unmatched.json()).toMatchObject({ fallback: true, path: '/does/not/exist' })
  })
})

describe('Route manifest cache (route-cache.ts)', () => {
  it('serializes, writes, reads, checks, and clears route cache manifests', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'stacks-route-cache-'))
    const cacheFile = join(tempDir, 'nested', 'routes.json')

    try {
      const router = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
      router.get('/health-check', 'Actions/HealthAction').name('health.check')
      router.get('/users/{user}/posts/{post:slug}', 'Actions/PostShowAction')
        .name('users.posts.show')
        .middleware(['auth'])
        .scopeBindings()
        .withTrashed()
      router.redirect('/old-home', '/home', 301)
      router.fallback('Actions/FallbackAction')

      expect(hasRouteCache(cacheFile)).toBe(false)
      expect(await readRouteCache(cacheFile)).toBeNull()

      const manifest = serializeRouteManifest(router)
      expect(manifest.version).toBe(1)
      expect(manifest.routeCount).toBe(3)
      expect(manifest.hasFallback).toBe(true)
      expect(manifest.namedRoutes).toEqual({
        'health.check': '/health-check',
        'users.posts.show': '/users/{user}/posts/{post}',
      })
      expect(manifest.redirects).toEqual([{ path: '/old-home', to: '/home', status: 301 }])

      const postRoute = manifest.routes.find(r => r.name === 'users.posts.show')
      expect(postRoute).toEqual({
        method: 'GET',
        path: '/users/{user}/posts/{post}',
        name: 'users.posts.show',
        handler: 'Actions/PostShowAction',
        middleware: ['auth'],
        paramNames: ['user', 'post'],
        paramColumns: { post: 'slug' },
        scopedBindings: true,
        withTrashed: true,
        static: false,
      })

      await writeRouteCache(router, cacheFile)
      expect(hasRouteCache(cacheFile)).toBe(true)

      // writeRouteCache serializes the router again, so only generatedAt can
      // differ from the manifest built above, and it can only move forward.
      const loaded = await readRouteCache(cacheFile)
      expect(loaded).not.toBeNull()
      const { generatedAt: loadedAt, ...loadedRest } = loaded!
      const { generatedAt: builtAt, ...builtRest } = manifest
      expect(loadedRest).toEqual(builtRest)
      expect(Date.parse(loadedAt)).toBeGreaterThanOrEqual(Date.parse(builtAt))

      expect(await clearRouteCache(cacheFile)).toBe(true)
      expect(hasRouteCache(cacheFile)).toBe(false)
      expect(await clearRouteCache(cacheFile)).toBe(false)

      // Strict mode throws when closure routes are present
      const closureRouter = createStacksRouter({ autoDiscoverRoutes: false, csrf: false })
      closureRouter.get('/inline', () => Response.json({ ok: true }))
      expect(() => serializeRouteManifest(closureRouter, { strict: true })).toThrow(/closure-based routes/i)

      // Corrupted cache returns null safely
      await Bun.write(cacheFile, '{invalid json')
      expect(await readRouteCache(cacheFile)).toBeNull()
    }
    finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})

it('Discovery stores a domain constraint separately from the HTTP method', () => {
  const router = createStacksRouter({ csrf: false })
  router.domain('{shop}.example.test', () => {
    router.get('/orders', () => 'ok')
  })
  expect(serializeRouteManifest(router).routes[0]).toMatchObject({
    method: 'GET',
    domain: '{shop}.example.test',
    path: '/orders',
  })
})

it('Discovery rejects broken route entries and mismatched counts in otherwise readable cache files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-route-manifest-'))
  const path = join(dir, 'routes.json')
  try {
    const router = createStacksRouter({ csrf: false })
    router.get('/orders', () => 'ok')
    const manifest = serializeRouteManifest(router)
    for (const patch of [{ routes: [null] }, { routeCount: 0 }, { namedRoutes: [] }, { redirects: [{}] }]) {
      await Bun.write(path, JSON.stringify({ ...manifest, ...patch }))
      expect(await readRouteCache(path)).toBeNull()
    }
  }
  finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

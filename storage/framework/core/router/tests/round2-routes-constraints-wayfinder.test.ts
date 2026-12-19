import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearUrlDefaults,
  createStacksRouter,
  generateWayfinderRoutes,
  getUrlDefaults,
  setUrlDefaults,
  signedUrl,
  signUrl,
  temporarySignedRoute,
  URL as UrlFacade,
  url,
  verifySignedUrl,
} from '../src'

const prevAppKey = process.env.APP_KEY
const prevAppUrl = process.env.APP_URL

afterEach(() => {
  clearUrlDefaults()
  if (prevAppKey === undefined)
    delete process.env.APP_KEY
  else
    process.env.APP_KEY = prevAppKey
  if (prevAppUrl === undefined)
    delete process.env.APP_URL
  else
    process.env.APP_URL = prevAppUrl
})

describe('Route registration & constraint parity', () => {
  it('supports route.view(), route.any(), route.controller(), and group({ as })', async () => {
    const router = createStacksRouter({ csrf: false })

    router.view('/welcome', 'welcome', { title: 'Hello' })
    router.any('/echo-method', req => ({ method: req.method }))

    class OrderController {
      index() {
        return { action: 'orders.index' }
      }

      show(req: { params: Record<string, string> }) {
        return { action: 'orders.show', id: req.params.id }
      }
    }

    router.group({ prefix: '/admin', as: 'admin.' }, () => {
      router.controller(OrderController, () => {
        router.get('/orders', 'index').name('orders.index')
        router.get('/orders/{id}', 'show').name('orders.show')
      })
    })

    const viewRes = await router.handleRequest(new Request('http://localhost/welcome'))
    expect(viewRes.status).toBe(200)
    expect(viewRes.headers.get('content-type')).toContain('text/html')

    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      const anyRes = await router.handleRequest(new Request('http://localhost/echo-method', { method }))
      expect(anyRes.status).toBe(200)
      expect(await anyRes.json()).toEqual({ method })
    }

    const idxRes = await router.handleRequest(new Request('http://localhost/admin/orders'))
    expect(await idxRes.json()).toEqual({ action: 'orders.index' })

    const showRes = await router.handleRequest(new Request('http://localhost/admin/orders/77'))
    expect(await showRes.json()).toEqual({ action: 'orders.show', id: '77' })

    process.env.APP_URL = 'https://app.test'
    expect(url('admin.orders.show' as any, { id: 77 })).toBe('https://app.test/admin/orders/77')
  })

  it('supports route.apiResource(), apiResources(), singleton(), and apiSingleton()', () => {
    const router = createStacksRouter({ csrf: false })

    router.apiResource('photos', 'Photo')
    router.apiResources({ comments: 'Comment', tags: 'Tag' }, { only: ['index', 'show'] })
    router.singleton('profile', 'Profile', { creatable: true, destroyable: true })
    router.apiSingleton('settings', 'Settings', { creatable: true, destroyable: true })

    const generated = generateWayfinderRoutes(router)
    const names = generated.routes.map(r => `${r.method} ${r.path} (${r.name})`)

    // apiResource registers index, store, show, update (PUT+PATCH), destroy
    expect(names).toContain('GET /photos (photos.index)')
    expect(names).toContain('POST /photos (photos.store)')
    expect(names).toContain('GET /photos/{id} (photos.show)')
    expect(names).toContain('PUT /photos/{id} (photos.update)')
    expect(names).toContain('PATCH /photos/{id} (photos.update)')
    expect(names).toContain('DELETE /photos/{id} (photos.destroy)')

    // apiResources respected `only: ['index', 'show']`
    expect(names).toContain('GET /comments (comments.index)')
    expect(names).toContain('GET /comments/{id} (comments.show)')
    expect(names).not.toContain('POST /comments (comments.store)')
    expect(names).toContain('GET /tags (tags.index)')

    // singleton registers show, edit, update, create, store, destroy WITHOUT {id}
    expect(names).toContain('GET /profile (profile.show)')
    expect(names).toContain('GET /profile/edit (profile.edit)')
    expect(names).toContain('GET /profile/create (profile.create)')
    expect(names).toContain('POST /profile (profile.store)')
    expect(names).toContain('PUT /profile (profile.update)')
    expect(names).toContain('PATCH /profile (profile.update)')
    expect(names).toContain('DELETE /profile (profile.destroy)')

    // apiSingleton omits create & edit HTML form routes
    expect(names).toContain('GET /settings (settings.show)')
    expect(names).toContain('POST /settings (settings.store)')
    expect(names).toContain('PUT /settings (settings.update)')
    expect(names).toContain('DELETE /settings (settings.destroy)')
    expect(names).not.toContain('GET /settings/edit (settings.edit)')
    expect(names).not.toContain('GET /settings/create (settings.create)')
  })

  it('supports route.domain() matching Host header and populating domain params', async () => {
    const router = createStacksRouter({ csrf: false })

    router.domain('api.example.com', () => {
      router.get('/status', () => ({ host: 'api' }))
    })

    router.domain('{tenant}.example.com', () => {
      router.get('/status', req => ({ tenant: req.params.tenant }))
    })

    const apiRes = await router.handleRequest(new Request('http://api.example.com/status', {
      headers: { Host: 'api.example.com' },
    }))
    expect(apiRes.status).toBe(200)
    expect(await apiRes.json()).toEqual({ host: 'api' })

    const tenantRes = await router.handleRequest(new Request('http://acme.example.com/status', {
      headers: { Host: 'acme.example.com:8080' },
    }))
    expect(tenantRes.status).toBe(200)
    expect(await tenantRes.json()).toEqual({ tenant: 'acme' })

    const wrongHost = await router.handleRequest(new Request('http://other.org/status', {
      headers: { Host: 'other.org' },
    }))
    expect(wrongHost.status).toBe(404)
  })

  it('enforces parameter constraints (.where*, route.pattern) and returns 404 on mismatch', async () => {
    const router = createStacksRouter({ csrf: false })
    router.pattern('globalId', '[0-9]+')

    router.get('/global/{globalId}', req => ({ id: req.params.globalId }))
    router.get('/num/{id}', req => ({ id: req.params.id })).whereNumber('id')
    router.get('/alpha/{word}', req => ({ word: req.params.word })).whereAlpha('word')
    router.get('/alnum/{code}', req => ({ code: req.params.code })).whereAlphaNumeric('code')
    router.get('/uuid/{id}', req => ({ id: req.params.id })).whereUuid('id')
    router.get('/ulid/{id}', req => ({ id: req.params.id })).whereUlid('id')
    router.get('/role/{role}', req => ({ role: req.params.role })).whereIn('role', ['admin', 'editor'])
    router.get('/custom/{year}/{slug}', req => req.params).where({ year: '\\d{4}', slug: '[a-z-]+' })

    expect((await router.handleRequest(new Request('http://localhost/global/42'))).status).toBe(200)
    expect((await router.handleRequest(new Request('http://localhost/global/abc'))).status).toBe(404)

    expect((await router.handleRequest(new Request('http://localhost/num/123'))).status).toBe(200)
    expect((await router.handleRequest(new Request('http://localhost/num/12a'))).status).toBe(404)

    expect((await router.handleRequest(new Request('http://localhost/alpha/Hello'))).status).toBe(200)
    expect((await router.handleRequest(new Request('http://localhost/alpha/Hello1'))).status).toBe(404)

    expect((await router.handleRequest(new Request('http://localhost/alnum/Abc123'))).status).toBe(200)
    expect((await router.handleRequest(new Request('http://localhost/alnum/Abc_123'))).status).toBe(404)

    expect((await router.handleRequest(new Request('http://localhost/uuid/550e8400-e29b-41d4-a716-446655440000'))).status).toBe(200)
    expect((await router.handleRequest(new Request('http://localhost/uuid/not-a-uuid'))).status).toBe(404)

    expect((await router.handleRequest(new Request('http://localhost/ulid/01ARZ3NDEKTSV4RRFFQ69G5FAV'))).status).toBe(200)
    expect((await router.handleRequest(new Request('http://localhost/ulid/invalid'))).status).toBe(404)

    expect((await router.handleRequest(new Request('http://localhost/role/admin'))).status).toBe(200)
    expect((await router.handleRequest(new Request('http://localhost/role/guest'))).status).toBe(404)

    expect((await router.handleRequest(new Request('http://localhost/custom/2026/hello-world'))).status).toBe(200)
    expect((await router.handleRequest(new Request('http://localhost/custom/26/hello-world'))).status).toBe(404)
  })
})

describe('Signed URLs (relative + temporarySignedRoute), URL.defaults, model keys, and Wayfinder', () => {
  it('supports relative signed URLs (`absolute: false`) and temporarySignedRoute()', () => {
    process.env.APP_KEY = 'super-secret-signing-key-for-tests-123456'
    process.env.APP_URL = 'https://app.example.com'

    const router = createStacksRouter({ csrf: false })
    router.get('/unsubscribe/{user}', () => 'ok').name('test.unsubscribe')

    const relativeSigned = signUrl('/unsubscribe/42', { ttl: 300, absolute: false })
    expect(relativeSigned.startsWith('/unsubscribe/42?')).toBe(true)
    expect(relativeSigned).toContain('expires=')
    expect(relativeSigned).toContain('signature=')
    expect(verifySignedUrl(relativeSigned, { absolute: false })).toEqual({ valid: true })
    // Verifying against full request URL with different host also works when `absolute: false`
    expect(verifySignedUrl(`http://internal:3000${relativeSigned}`, { absolute: false })).toEqual({ valid: true })
    // Tampered query fails
    expect(verifySignedUrl(`${relativeSigned}&tamper=1`, { absolute: false }).valid).toBe(false)

    const tempRoute = temporarySignedRoute('test.unsubscribe' as any, 600, { user: 99 }, { absolute: false })
    expect(tempRoute.startsWith('/unsubscribe/99?')).toBe(true)
    expect(verifySignedUrl(tempRoute, { absolute: false })).toEqual({ valid: true })

    const absSigned = signedUrl('test.unsubscribe' as any, { user: 99 }, { ttl: 600 })
    expect(absSigned.startsWith('https://app.example.com/unsubscribe/99?')).toBe(true)
    expect(verifySignedUrl(absSigned)).toEqual({ valid: true })
  })

  it('supports URL.defaults() and model-instance route key extraction in url()', () => {
    process.env.APP_URL = 'https://blog.example.com'
    const router = createStacksRouter({ csrf: false })
    router.get('/{locale}/posts/{post}', () => 'ok').name('localized.posts.show')
    router.get('/about', () => 'ok').name('about.page')

    UrlFacade.defaults({ locale: 'en' })
    expect(getUrlDefaults()).toEqual({ locale: 'en' })

    // Model with getRouteKey()
    expect(url('localized.posts.show' as any, {
      post: { id: 1, slug: 'ignored', getRouteKey: () => 'custom-key' },
    })).toBe('https://blog.example.com/en/posts/custom-key')

    // Model with slug
    expect(url('localized.posts.show' as any, {
      post: { id: 2, slug: 'hello-stacks' },
    })).toBe('https://blog.example.com/en/posts/hello-stacks')

    // Model with uuid
    expect(url('localized.posts.show' as any, {
      post: { uuid: 'u-1234', id: 3 },
    })).toBe('https://blog.example.com/en/posts/u-1234')

    // Model with id
    expect(url('localized.posts.show' as any, {
      post: { id: 42 },
    })).toBe('https://blog.example.com/en/posts/42')

    // Explicit param overrides default
    expect(url('localized.posts.show' as any, { locale: 'fr', post: { id: 5 } }))
      .toBe('https://blog.example.com/fr/posts/5')

    // Unrelated route does NOT get `?locale=en` leaked into its query string
    expect(url('about.page' as any)).toBe('https://blog.example.com/about')

    setUrlDefaults({ locale: 'de' })
    expect(url('localized.posts.show' as any, { post: { id: 7 } }))
      .toBe('https://blog.example.com/de/posts/7')
  })

  it('generates strongly-typed Wayfinder routes with url(), method, and form() (_method spoofing)', async () => {
    const router = createStacksRouter({ csrf: false })
    router.get('/posts/{post}', () => 'ok').name('posts.show')
    router.put('/posts/{post}', () => 'ok').name('posts.update')
    router.delete('/posts/{post}', () => 'ok').name('posts.destroy')
    router.post('/posts', () => 'ok').name('posts.store')

    const { code, routes } = generateWayfinderRoutes(router)
    expect(routes).toHaveLength(4)
    expect(code).toContain('export const postsShow')
    expect(code).toContain('export const postsUpdate')
    expect(code).toContain('export const routes = {')

    // Dynamically import the generated TS module via data URL to verify runtime correctness!
    const mod = await import(`data:text/typescript;base64,${Buffer.from(code).toString('base64')}`)
    expect(mod.routes.posts.show.method).toBe('GET')
    expect(mod.routes.posts.show.url({ post: { slug: 'my-post' } }, { page: 2 })).toBe('/posts/my-post?page=2')
    expect(mod.routes.posts.store.form()).toEqual({ action: '/posts', method: 'post' })
    expect(mod.routes.posts.update.form({ post: 42 })).toEqual({
      action: '/posts/42?_method=PUT',
      method: 'post',
      fields: { _method: 'PUT' },
    })
    expect(mod.routes.posts.destroy.form({ post: 42 })).toEqual({
      action: '/posts/42?_method=DELETE',
      method: 'post',
      fields: { _method: 'DELETE' },
    })
  })
})

describe('Discovery of Wayfinder route names', () => {
  it('keeps unnamed methods out of the named lookup on a shared path', async () => {
    const router = createStacksRouter({ csrf: false })
    router.get('/reports', () => 'list').name('reports.list')
    router.post('/reports', () => 'create')
    const { code } = generateWayfinderRoutes(router)
    const mod = await import(`data:text/typescript;base64,${Buffer.from(code).toString('base64')}`)
    expect(mod.routes.reports.list.method).toBe('GET')
    expect(generateWayfinderRoutes(router, { includeUnnamed: false }).routes).toHaveLength(1)
  })
})

it('Discovery emits one TypeScript property per named route while exporting every method', async () => {
  const router = createStacksRouter({ csrf: false })
  router.match(['PUT', 'PATCH'], '/posts/{id}', () => 'ok').name('posts.edit')
  const { code } = generateWayfinderRoutes(router)
  expect(code.match(/"posts\.edit":/g)).toHaveLength(1)
  const mod = await import(`data:text/typescript;base64,${Buffer.from(code).toString('base64')}`)
  expect(mod.postsEdit.method).toBe('PUT')
  expect(mod.postsEdit2.method).toBe('PATCH')
  expect(mod.routes.posts.edit).toBe(mod.routesByName['posts.edit'])
})

it('Discovery builds URLs and form actions on the registered domain without querying for host parameters', async () => {
  const router = createStacksRouter({ csrf: false })
  router.domain('{tenant}.example.test', () => {
    router.get('/orders/{id}', () => 'ok').name('orders.view')
  })
  const { code } = generateWayfinderRoutes(router, { baseUrl: 'https://api.example.test:8080/v1/' })
  const mod = await import(`data:text/typescript;base64,${Buffer.from(code).toString('base64')}`)
  expect(mod.ordersView.url({ tenant: 'west', id: 10 }, { page: 1 })).toBe('https://west.example.test:8080/v1/orders/10?page=1')
  expect(mod.ordersView.form({ tenant: 'east', id: 11 }).action).toBe('https://east.example.test:8080/v1/orders/11')
  expect(() => mod.ordersView.url({ id: 10 })).toThrow(/tenant/)
})

it('Discovery uses the bound column or the model key when building a Wayfinder path', async () => {
  const router = createStacksRouter({ csrf: false })
  router.get('/orders/{order:code}', () => 'ok').name('orders.show')
  const { code } = generateWayfinderRoutes(router)
  const mod = await import(`data:text/typescript;base64,${Buffer.from(code).toString('base64')}`)
  const order = { id: 10, code: 'a/b', slug: 'other' }
  expect(mod.ordersShow.url({ order })).toBe('/orders/a%2Fb')
  expect(mod.ordersShow.form({ order: { ...order, getRouteKeyName: () => 'id' } }).action).toBe('/orders/10')
})

it('Discovery normalizes outer slashes consistently on CRUD and singleton registrations', () => {
  const router = createStacksRouter({ csrf: false })
  router.resource('/posts/', 'Actions/Blog/Blog', { only: ['show'] })
  router.apiResource('photos/', 'Photo', { only: ['show'] })
  router.singleton('/profile/', 'Profile', { only: ['show'] })
  router.apiSingleton('settings/', 'Settings', { only: ['show'] })
  expect(generateWayfinderRoutes(router).routes.map(r => [r.name, r.path])).toEqual([
    ['posts.show', '/posts/{id}'],
    ['photos.show', '/photos/{id}'],
    ['profile.show', '/profile'],
    ['settings.show', '/settings'],
  ])
})

it('typechecks generated helpers with interface, class and custom column route keys', () => {
  const router = createStacksRouter({ csrf: false })
  router.get('/orders/{order:code}', () => 'ok').name('orders.show')
  const directory = mkdtempSync(join(tmpdir(), 'wayfinder-'))
  try {
    writeFileSync(join(directory, 'routes.ts'), generateWayfinderRoutes(router).code)
    writeFileSync(join(directory, 'consumer.ts'), `
import { ordersShow } from './routes'
interface Order { id: number }
class Invoice { id = 3 }
const order: Order = { id: 2 }
ordersShow.url({ order })
ordersShow.form({ order: new Invoice() })
ordersShow.url({ order: { code: 'draft' } })
`)
    writeFileSync(join(directory, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { strict: true, noEmit: true, target: 'ESNext', module: 'Preserve', types: [] },
      files: ['consumer.ts'],
    }))
    const check = Bun.spawnSync([process.execPath, 'x', '--bun', 'tsc', '--project', directory, '--pretty', 'false'])
    expect(check.exitCode, check.stdout.toString() + check.stderr.toString()).toBe(0)
  }
  finally {
    rmSync(directory, { recursive: true, force: true })
  }
}, 30_000)

it('retains per-method names, domains and bindings when discovering all registered routes', async () => {
  const router = createStacksRouter({ csrf: false })
  router.domain('{tenant}.example.test', () => {
    router.get('/wayfinder-products/{product:sku}', () => 'show').name('inventory.view')
    router.post('/wayfinder-products/{product:sku}', () => 'create')
  })
  const { code, routes } = generateWayfinderRoutes()
  const products = routes.filter(entry => entry.path.startsWith('/wayfinder-products/'))
  expect(products.map(entry => [entry.method, entry.name])).toEqual([['GET', 'inventory.view'], ['POST', undefined]])
  const mod = await import(`data:text/typescript;base64,${Buffer.from(code).toString('base64')}`)
  expect(mod.routes.inventory.view.url({ tenant: 'west', product: { id: 1, sku: 'a/b' } }))
    .toBe('//west.example.test/wayfinder-products/a%2Fb')
})

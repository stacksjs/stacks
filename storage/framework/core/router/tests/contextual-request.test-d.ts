/**
 * Compile-time verification that route handlers, middleware, validation
 * responders, and grouped routes contextually type `request` with zero
 * explicit `(request: Request)` annotations, and narrow every parameter
 * accessor to the path's own parameters.
 */

import type { EnhancedRequest, RequestFor } from '@stacksjs/bun-router/runtime'
import type { Request as StacksRequest } from '@stacksjs/router'
import { route, setValidationResponse } from '@stacksjs/router'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
type Expect<T extends true> = T

// ── inline route handlers across every HTTP verb need zero annotations ────

route.get('/ctx/users/{id}/posts/{postId?}', async (request) => {
  const id: string = request.params.id
  const postId: string | undefined = request.params.postId
  const viaGetParam: string = request.getParam('id')
  const viaOptionalParam: string | undefined = request.getParam('postId')
  const viaGetParamWithDefault: string = request.getParam('postId', 'latest')
  const viaParamWithDefault: string = request.param('postId', 'latest')
  const asInt: number | null = request.getParamAsInt('id')
  const matchedRoutePath: string | undefined = request.route?.path
  const allParams = request.getParams()
  const _checkAll: Expect<Equal<typeof allParams, { id: string, postId?: string }>> = true
  const user = await request.user()
  const isContact: boolean = request.routeIs('contact.send')
  const isWildcard: boolean = request.routeIs('email.*')

  return { id, postId, viaGetParam, viaOptionalParam, viaGetParamWithDefault, viaParamWithDefault, asInt, matchedRoutePath, user, isContact, isWildcard, _checkAll }
})

route.head('/ctx/assets/{assetId}', (request) => {
  const id: string = request.getParam('assetId')
  return new Response(null, { headers: { 'x-asset': id } })
})

route.post('/ctx/items/{itemId}', async (request) => {
  const body = request.getJsonBody()
  const id = request.getParamAsInt('itemId')
  return { body, id }
})

route.fallback((request) => {
  const acceptsJson: boolean = request.expectsJson()
  return { acceptsJson, url: request.url }
})

// ── route.use() middleware contextually types `request` as StacksRequest ──

route.use(async (request, next) => {
  const token = request.bearerToken()
  const user = await request.user()
  void [token, user]
  return next()
})

// ── setValidationResponse() contextually types `request` as StacksRequest ─

setValidationResponse((errors, request) => {
  const wantsJson: boolean = request.expectsJson()
  return Response.json({ errors, wantsJson }, { status: 422 })
})

// ── route.group() forwards prefix params into nested scoped route handlers ─

route.group({ prefix: '/orgs/{orgId}' }, (group) => {
  group.get('/members/{memberId}', (request) => {
    const orgId: string = request.params.orgId
    const memberId: string = request.params.memberId
    const orgFromHelper: string = request.getParam('orgId')
    const memberInt: number | null = request.getParamAsInt('memberId')
    return { orgId, memberId, orgFromHelper, memberInt }
  }).whereNumber('orgId').whereNumber('memberId')

  group.group({ prefix: '/teams/{teamId}' }, (nested) => {
    nested.delete('/invites/{inviteId}', (request) => {
      const orgId: string = request.getParam('orgId')
      const teamId: string = request.getParam('teamId')
      const inviteId: string = request.getParam('inviteId')
      return { orgId, teamId, inviteId }
    })
  })
})

// ── negative assertions: invalid param keys and route names fail compile ──

export function negativeChecks(): void {
  route.get('/ctx/only/{id}', (request) => {
    // @ts-expect-error `slug` is not in `/ctx/only/{id}`
    void request.getParam('slug')
    // @ts-expect-error `slug` is not in `/ctx/only/{id}`
    void request.param('slug')
    // @ts-expect-error `slug` is not in `/ctx/only/{id}`
    void request.getParamAsInt('slug')
    // @ts-expect-error unregistered non-wildcard route name
    void request.routeIs('does.not.exist')
    return { ok: true }
  })

  route.get('/ctx/static', (request) => {
    // @ts-expect-error `/ctx/static` declares no parameters
    void request.getParam('id')
    return { ok: true }
  })

  route.group({ prefix: '/orgs/{orgId}' }, (group) => {
    group.get('/members/{memberId}', (request) => {
      // @ts-expect-error neither group prefix nor route declares `projectId`
      void request.getParam('projectId')
      return { ok: true }
    })
  })
}

// ── route.domain(), route.controller(), and route.bind() narrowing ────────

class OrderController {
  index() {
    return []
  }

  show() {
    return { id: 1 }
  }
}

route.domain('{tenant}.example.com', (domain) => {
  domain.get('/orders/{orderId}', (request) => {
    const tenant: string = request.params.tenant
    const orderId: string = request.params.orderId
    const tenantParam: string = request.getParam('tenant')
    return { tenant, orderId, tenantParam }
  })
})

route.group({ domain: '{tenant}.example.com', prefix: '/orgs/{orgId}', controller: OrderController }, (group) => {
  group.get('/orders/{orderId}', 'show')
  group.get('/orders', 'index')
  group.post('/orders/{orderId}', (request) => {
    const tenant: string = request.params.tenant
    const orgId: string = request.params.orgId
    const orderId: string = request.params.orderId
    return { tenant, orgId, orderId }
  })
  // @ts-expect-error `shwo` is not a method on OrderController nor a registered ActionPath
  group.get('/orders/{orderId}/bad', 'shwo')
})

route.controller(OrderController, (ctrl) => {
  ctrl.get('/ctrl/orders', 'index')
  ctrl.get('/ctrl/orders/{id}', 'show')
  // @ts-expect-error `missingMethod` does not exist on OrderController
  ctrl.get('/ctrl/orders/bad', 'missingMethod')
})

route.bind('order', async (value, ctx) => {
  const user = await ctx.request?.user()
  const wantsJson: boolean | undefined = ctx.request?.expectsJson()
  const parentUserEmail: string | undefined = ctx.parentModels?.user?.email
  return { value, user, wantsJson, parentUserEmail }
})

route.get('/ctx/health-check', () => ({ ok: true })).monitor({ expect: [200, '2xx'] })
// @ts-expect-error invalid HTTP status class in monitor expect
route.get('/ctx/health-bad', () => ({ ok: true })).monitor({ expect: ['9xx'] })

// ── ScopedStacksRouter preserves prefix/controller across version, view, redirect ──

route.group({ prefix: '/orgs/{orgId}', controller: OrderController }, (group) => {
  group.view('/members/{memberId}', 'member').whereNumber('orgId').whereNumber('memberId')
  group.redirect('/legacy/{legacyId}', '/next').whereNumber('orgId').whereNumber('legacyId')
  group.permanentRedirect('/old/{oldId}', '/next').whereNumber('orgId').whereNumber('oldId')

  group.version('v1', (v1) => {
    v1.get('/items/{itemId}', (request) => {
      const orgId: string = request.params.orgId
      const itemId: string = request.params.itemId
      return { orgId, itemId }
    })
    v1.get('/orders', 'index')
    // @ts-expect-error outer controller methods remain checked inside version()
    v1.get('/orders/bad', 'typoMethod')
  })

  group.version('v2', { prefix: '/regions/{region}' }, (v2) => {
    v2.get('/items/{itemId}', (request) => {
      const orgId: string = request.params.orgId
      const region: string = request.params.region
      const itemId: string = request.params.itemId
      return { orgId, region, itemId }
    })
  })
})

// ── RequestInstance param() and getParam() preserve optional param types ──

export function requestInstanceParamChecks(
  req: import('@stacksjs/types').RequestInstance<Record<string, unknown>, { id: string, slug?: string }>,
): void {
  const id: string = req.getParam('id')
  const slug = req.getParam('slug')
  const _slugIsOptional: Expect<Equal<typeof slug, string | undefined>> = true
  const slugViaParam = req.param('slug')
  const _slugParamOptional: Expect<Equal<typeof slugViaParam, string | undefined>> = true
  const slugWithDefault = req.param('slug', 'latest')
  const _slugDefaultIsString: Expect<Equal<typeof slugWithDefault, string>> = true
  const dynamicParam = req.param('other')
  const _dynamicIsOptional: Expect<Equal<typeof dynamicParam, string | undefined>> = true
  void [id, _slugIsOptional, _slugParamOptional, _slugDefaultIsString, _dynamicIsOptional]
}

// ── Inline route handlers narrow get/input, getModel, boundModels, user(), validate(), and only() ──

route.post('/ctx/users/{user}/posts/{post:slug}/{tab?}', async (request) => {
  // get()/input() narrow declared path parameters without annotations
  const userId: string = request.get('user')
  const postSlug: string = request.input('post')
  const tab: string | undefined = request.get('tab')
  const tabWithDefault: string = request.get('tab', 'overview')

  // getModel() and boundModels resolve hydrated model records directly from app/Models
  const boundUser = request.getModel('user')
  const boundUserEmail: string | undefined = boundUser?.email
  const boundPost = request.getModel('post')
  const boundPostTitle: string | undefined = boundPost?.title
  const directBoundEmail: string | undefined = request.boundModels?.user?.email

  // user() carries the app's User model columns even without importing @stacksjs/auth
  const authUser = await request.user()
  const authEmail: string | undefined = authUser?.email

  // validate() infers inline rules directly on inline route handlers
  const validated = await request.validate({
    title: { rule: { __isRequired: true as const, validate: (v: string) => v.length > 0 } },
    views: { rule: { validate: (v: number) => v >= 0 } },
  })
  const validatedTitle: string = validated.title
  const validatedViews: number | undefined = validated.views

  // only() infers requested literal keys without an explicit type argument
  const subset = request.only(['title', 'views'])
  const _subsetCheck: Expect<Equal<typeof subset, Partial<Record<'title' | 'views', unknown>>>> = true

  return {
    userId,
    postSlug,
    tab,
    tabWithDefault,
    boundUserEmail,
    boundPostTitle,
    directBoundEmail,
    authEmail,
    validatedTitle,
    validatedViews,
    _subsetCheck,
  }
})

// ── apiResources(), singleton(), and apiSingleton() verify backing actions ──

export function resourceAndSingletonChecks(): void {
  route.apiResources({ posts: 'Cms/Post', comments: 'Cms/Comment' }, { only: ['index', 'show'] })
  route.apiSingleton('post', 'Cms/Post')
  route.apiSingleton('post', 'Cms/Post', { creatable: true, destroyable: true })
  route.singleton('post', 'Cms/Post', { only: ['show', 'update'] })

  // @ts-expect-error `Cms/NoSuchResource` has no Index/Show actions
  route.apiResources({ ghost: 'Cms/NoSuchResource' }, { only: ['index', 'show'] })
  // @ts-expect-error `Cms/NoSuchSingleton` has no Show/Update actions
  route.apiSingleton('ghost', 'Cms/NoSuchSingleton')
  // @ts-expect-error `Cms/Post` has no EditAction required by full web singleton
  route.singleton('post', 'Cms/Post')
}

// Named handlers using StacksRequest, RouteRequest<TPath>, and EnhancedRequest

type RouteRequest<TPath extends string> = Omit<StacksRequest, 'params' | 'getParam' | 'getParamAsInt'>
  & Pick<RequestFor<TPath>, 'params' | 'getParam'>
  & {
    getParamAsInt: (key: keyof RequestFor<TPath>['params'] & string) => number | null
  }

async function handleStaticRouteRequest(request: RouteRequest<'/ctx/extracted/saved'>) {
  const business = request.get('business') ?? ''
  return { business, matched: request.route?.path }
}

async function handleParamRouteRequest(request: RouteRequest<'/ctx/extracted/groups/{code}'>) {
  const code: string = request.getParam('code')
  const business = request.get('business') ?? ''
  return { code, business, matched: request.route?.path }
}

async function handleOptionalParamRouteRequest(request: RouteRequest<'/ctx/extracted/groups/{code}/{tab?}'>) {
  const code: string = request.getParam('code')
  const tab: string | undefined = request.getParam('tab')
  const tabFallback: string = request.getParam('tab', 'overview')
  return { code, tab, tabFallback }
}

async function handlePlainStacksRequest(request: StacksRequest) {
  const business = request.get('business') ?? ''
  const wantsJson: boolean = request.expectsJson()
  return { business, wantsJson }
}

async function handleLegacyEnhancedRequest(request: EnhancedRequest) {
  return { url: request.url, hasGet: typeof request.get === 'function' }
}

export function extractedHandlerChecks(): void {
  route.get('/ctx/extracted/saved', handleStaticRouteRequest)
  route.post('/ctx/extracted/saved', handleStaticRouteRequest)
  route.get('/ctx/extracted/groups/{code}', handleParamRouteRequest)
  route.get('/ctx/extracted/groups/{code}/{tab?}', handleOptionalParamRouteRequest)
  route.get('/ctx/extracted/plain', handlePlainStacksRequest)
  route.post('/ctx/extracted/plain/{id}', handlePlainStacksRequest)
  route.get('/ctx/extracted/legacy', handleLegacyEnhancedRequest)

  route.group({ prefix: '/ctx/extracted' }, (group) => {
    group.get('/saved', handleStaticRouteRequest)
    group.get('/groups/{code}', handleParamRouteRequest)
    group.post('/plain/{id}', handlePlainStacksRequest)
  })

  // @ts-expect-error handler expects `{code}` but route declares `{wrong}`
  route.get('/ctx/extracted/groups/{wrong}', handleParamRouteRequest)
}

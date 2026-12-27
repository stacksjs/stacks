/**
 * Compile-time verification that route handlers, middleware, validation
 * responders, and grouped routes contextually type `request` with zero
 * explicit `(request: Request)` annotations, and narrow every parameter
 * accessor to the path's own parameters.
 */

import { route, setValidationResponse } from '@stacksjs/router'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
type Expect<T extends true> = T

// ── inline route handlers across every HTTP verb need zero annotations ────

route.get('/ctx/users/{id}/posts/{postId?}', async (request) => {
  const id: string = request.params.id
  const postId: string | undefined = request.params.postId
  const viaGetParam: string = request.getParam('id')
  const viaOptionalParam: string | undefined = request.getParam('postId')
  const viaParamWithDefault: string = request.param('postId', 'latest')
  const asInt: number | null = request.getParamAsInt('id')
  const viaRoute: number | string | null = request.route('id')
  const allParams = request.getParams()
  const _checkAll: Expect<Equal<typeof allParams, { id: string, postId?: string }>> = true
  const user = await request.user()
  const isContact: boolean = request.routeIs('contact.send')
  const isWildcard: boolean = request.routeIs('email.*')

  return { id, postId, viaGetParam, viaOptionalParam, viaParamWithDefault, asInt, viaRoute, user, isContact, isWildcard, _checkAll }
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
    // @ts-expect-error `slug` is not in `/ctx/only/{id}`
    void request.route('slug')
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

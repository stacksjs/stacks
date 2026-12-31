/**
 * Regression test for stacksjs/stacks#3776:
 * Passing `new Action({...})` instances (from `@stacksjs/actions` or
 * `@stacksjs/actions/runtime`) to `route.*(...)`, scoped group routers, and
 * `wrapAction(...)` must typecheck without casts, while preserving contextual
 * typing for inline route handlers and rejecting non-HTTP/event handlers.
 */

import type { EnhancedRequest } from '@stacksjs/bun-router/runtime'
import type { ActionRequest, RequestInstance } from '@stacksjs/types'
import { Action as RootAction } from '@stacksjs/actions'
import { Action } from '@stacksjs/actions/runtime'
import { schema } from '@stacksjs/validation/runtime'
import type { RouterAction, RouterActionRequest, StacksRequest } from '../src/index'
import { createStacksRouter, refuse, route, wrapAction } from '../src/index'

// Exact repro from stacksjs/stacks#3776
const ReproAction = new Action({
  name: 'Repro',
  method: 'GET',
  handle: () => new Response('ok'),
})

route.get('/repro', ReproAction)

// Validated action with narrowed request body and all lifecycle hooks
const CreatePostAction = new RootAction({
  name: 'CreatePost',
  method: 'POST',
  path: '/posts/{id}',
  validations: {
    title: { rule: schema.string().required() },
    views: { rule: schema.number() },
  },
  authorize(request) {
    return request.params.id.length > 0
  },
  before(request) {
    if (!request.get('title'))
      return new Response('missing', { status: 400 })
  },
  validationResponse(errors, request) {
    return Response.json({ errors, url: request.url }, { status: 400 })
  },
  handle(request) {
    const id: string = request.params.id
    const title: string = request.get('title')
    return { id, title }
  },
  notice: (result, request) => `Saved ${result.title} (${request.method})`,
  next: result => `/posts/${result.id}`,
})

// Model-backed action
interface FakePostRow {
  [key: string]: unknown
  id: number
  title: string
}

const FakePostModel = {
  name: 'Post',
  find: (_id: number) => ({
    getAttributes: (): FakePostRow => ({ id: 1, title: 'hello' }),
  }),
}

const UpdatePostAction = new Action({
  name: 'UpdatePost',
  model: FakePostModel,
  handle(request) {
    const title: string = request.get('title')
    return { title }
  },
})

// Explicit ActionRequest / RequestInstance parameter annotations
const ExplicitActionReq = new Action({
  name: 'ExplicitActionReq',
  handle(request: ActionRequest<{ title: string }>) {
    return { title: request.get('title') }
  },
})

const ExplicitReqInstance = new Action({
  name: 'ExplicitReqInstance',
  handle(request: RequestInstance) {
    return { url: request.url }
  },
})

const isolated = createStacksRouter({ autoDiscoverRoutes: false })

// Every HTTP verb + match + any + fallback
isolated.get('/a', ReproAction)
isolated.post('/a', CreatePostAction)
isolated.put('/a', UpdatePostAction)
isolated.patch('/a', ExplicitActionReq)
isolated.delete('/a', ExplicitReqInstance)
isolated.options('/a', ReproAction)
isolated.head('/a', ReproAction)
isolated.any('/any', ReproAction)
isolated.match(['GET', 'POST'], '/match', CreatePostAction)
isolated.fallback(ReproAction)

// Scoped router inside group / prefix / domain
isolated.group({ prefix: '/v1' }, (r) => {
  r.get('/repro', ReproAction)
  r.post('/posts/{id}', CreatePostAction)
  r.put('/posts/{id}', UpdatePostAction)
  r.patch('/posts/{id}', ExplicitActionReq)
  r.delete('/posts/{id}', ExplicitReqInstance)
  r.options('/posts/{id}', ReproAction)
  r.head('/posts/{id}', ReproAction)
  r.any('/posts/{id}', ReproAction)
  r.match(['GET', 'POST'], '/posts/{id}', CreatePostAction)
})

// Async validated action returning data or a refusal with notice/next callbacks
const AsyncRefusalAction = new Action({
  name: 'AsyncRefusal',
  validations: {
    email: { rule: schema.string().email().required() },
  },
  async handle(request) {
    const email: string = request.get('email')
    if (email === 'blocked@example.com')
      return refuse('Blocked address', { field: 'email' })

    return { subscribed: true, email }
  },
  notice: result => `Subscribed ${result.email}`,
  next: () => '/thanks',
})

// Minimal Action with only handle
const MinimalAction = new Action({
  handle: () => ({ ok: true }),
})

// Direct wrapAction() and RouterAction assignability
const _wrappedRepro = wrapAction(ReproAction, 'GET:/repro')
const _wrappedCreate = wrapAction(CreatePostAction, 'POST:/posts/{id}')
const _wrappedAsync = wrapAction(AsyncRefusalAction, 'POST:/subscribe')
const _asRouterAction: RouterAction = CreatePostAction

isolated.post('/subscribe', AsyncRefusalAction)
isolated.get('/minimal', MinimalAction)

// Plain action objects (with StacksRequest, EnhancedRequest, and contextual typing)
isolated.get('/plain-stacks', {
  handle(req: StacksRequest) {
    return { token: req.bearerToken(), url: req.url }
  },
})
isolated.get('/plain-enhanced', {
  handle(req: EnhancedRequest) {
    return { method: req.method }
  },
})
isolated.get('/plain-contextual', {
  handle(req) {
    const _base: RouterActionRequest = req
    return { method: _base.method, url: _base.url }
  },
})

// Inline arrow handlers keep path-narrowed contextual typing and StacksRequest support
isolated.get('/users/{id}', (req) => {
  const id: string = req.params.id
  return { id, token: req.bearerToken() }
})
const namedStacksHandler = (req: StacksRequest) => ({ token: req.bearerToken() })
const namedEnhancedHandler = (req: EnhancedRequest) => ({ method: req.method })
isolated.get('/named-stacks', namedStacksHandler)
isolated.get('/named-enhanced', namedEnhancedHandler)

// Negatives: event-only actions, non-request action objects, and bad path params must fail
const EventOnlyAction = new Action({
  name: 'UserRegisteredEvent',
  invocation: 'event',
  validations: {
    userId: { rule: schema.number().required() },
  },
  handle(payload) {
    return { userId: payload.userId }
  },
})

export function checkRouterActionRejections(): void {
  // @ts-expect-error event-invoked Action expects an event payload, not an HTTP request
  isolated.post('/event-action', EventOnlyAction)

  // @ts-expect-error action object taking a non-request parameter must not match RouterAction
  isolated.get('/bad-param', { handle: (count: number) => count + 1 })

  // @ts-expect-error object without handle() is not a valid route handler
  isolated.get('/missing-handle', { run: () => 'nope' })

  isolated.get('/users/{id}', (req) => {
    // @ts-expect-error inline path narrowing must still reject unknown param names
    return { nope: req.params.slug }
  })
}

void [_wrappedRepro, _wrappedCreate, _wrappedAsync, _asRouterAction]

/**
 * What an action's `handle` is handed, and what it knows about it.
 *
 * Two shapes, and until now only one of them was expressible without four
 * positional type arguments - so nearly every event-invoked action was written
 * against a request that never arrives. `app/Events.ts` maps an event onto an
 * action name and the event system calls `handle(payload, event)`; an action
 * written as `request.get('id')` threw `request.get is not a function` the
 * first time its event fired, and nothing in the types disagreed.
 *
 * Checked by `bun run typecheck`; nothing here executes.
 */

import { Action } from '@stacksjs/actions'
import { schema } from '@stacksjs/validation/runtime'

// ── event-invoked: handle receives the payload, typed by validations ──────

/*
 * Optionality comes from the rules. A field whose rule went through
 * `.required()` is a required key; everything else is optional and the handler
 * has to guard it. Before this, every declared field typed as present - so a
 * payload that legitimately omits one handed the handler a `string` that was
 * `undefined` at runtime.
 */
const notify = new Action({
  name: 'Notify',
  invocation: 'event',
  validations: {
    id: { rule: schema.number().integer().positive().required() },
    name: { rule: schema.string().required() },
    nickname: { rule: schema.string() },
  },
  async handle(user) {
    const id: number = user.id
    const name: string = user.name
    // Not `string`: nothing declared it required.
    const nickname: string | undefined = user.nickname
    return { id, name, nickname }
  },
})

export async function payloadIsTyped(): Promise<void> {
  await notify.handle({ id: 1, name: 'x' })

  // The optional one may simply be absent.
  await notify.handle({ id: 1, name: 'x', nickname: 'xx' })

  // @ts-expect-error `id` is a number, from its validation rule
  await notify.handle({ id: 'one', name: 'x' })

  // @ts-expect-error `name` went through `.required()`
  await notify.handle({ id: 1 })
}

/*
 * `.required()` has to survive whatever follows it in the chain. It did not
 * always: the marker sat on `required()` alone, so `.required().min(5)` handed
 * back the plain validator and dropped it - which made whether a field read as
 * required depend on WHERE in the chain it was written, and
 * `schema.string().required().min(5).max(100)` is how the models are written.
 */
const chainOrder = new Action({
  name: 'ChainOrder',
  invocation: 'event',
  validations: {
    first: { rule: schema.string().required().min(5).max(100) },
    last: { rule: schema.string().min(5).max(100).required() },
  },
  async handle(payload) {
    const first: string = payload.first
    const last: string = payload.last
    return { first, last }
  },
})

export const orderDoesNotMatter = chainOrder

// ── http-invoked: handle receives a request, keyed by validations ─────────

const store = new Action({
  name: 'Store',
  path: '/posts/{postId}/comments',
  validations: {
    body: { rule: schema.string().required() },
    rating: { rule: schema.number().required() },
    // Not required, so `get()` hands back something the handler has to guard -
    // which is the whole point: an optional field that types as present is the
    // type saying something the runtime does not.
    note: { rule: schema.string() },
  },
  async handle(request) {
    const body: string = request.get('body')
    const rating: number = request.get('rating')
    const note: string | undefined = request.get('note')

    // Path params are reachable through `get()` too, because the runtime
    // merges them into the same input bag. This used to be `any` while
    // `request.params.postId` beside it was `string`.
    const viaGet: string = request.get('postId')
    const viaParams: string = request.params.postId

    // A key that is neither stays open: query strings carry keys no
    // validation block mentions, and rejecting them would be wrong.
    const openEnded = request.get('page')

    return { body, rating, note, viaGet, viaParams, openEnded }
  },
})

export const stored = store

// ── no validations: unchanged, everything stays open ──────────────────────

const bare = new Action({
  name: 'Bare',
  async handle(request) {
    const anything = request.get('whatever')
    return { anything }
  },
})

export const untouched = bare

// ── the action names `runAction` accepts ──────────────────────────────────

/*
 * `runAction`'s parameter was
 *
 *   type ActionPath = string // TODO: narrow this by automating its generation
 *   type ActionName = string // TODO: narrow this by automating its generation
 *   type Action = ActionPath | ActionName | string
 *
 * All three members were `string`, so the union collapsed to `string`: no name
 * was checked and none was offered as a completion. The registry those TODOs
 * ask for exists - it is the same auto-imports name map `schedule.action()`
 * already reads - so it is wired up here too.
 *
 * The parameter stays OPEN via `(string & {})`, because a genuinely dynamic
 * path is legitimate: `runAction('dev/views')` is a framework entry point, and
 * a `/actions/:name` route passes one straight through. What `(string & {})`
 * buys over a bare `string` is that the declared names survive as completions
 * instead of being erased.
 */

import type { RunnableActionName } from '../src/helpers/utils'

declare const someString: string

// The registry is populated: an arbitrary string is NOT one of the names.
// If this stops failing, the augmentation has silently gone missing and the
// name type has fallen back to `string`, constraining nothing.
// @ts-expect-error - `string` is wider than the declared action names.
export const registryIsPopulated: RunnableActionName = someString

// A real action resolves.
export const knownAction: RunnableActionName = 'Actions/SendWelcomeEmail'

// ── notice: told what `handle` returned (stacksjs/stacks#3312) ────────────

/*
 * The words a browser form is sent back with depend on the outcome, so the
 * function sees the handler's own return type, not the `ActionResult` union.
 */
void new Action({
  name: 'TokenRevoke',
  method: 'POST',
  notice: result => result.already_revoked ? 'That token was already revoked' : 'Token revoked',
  handle: () => ({ id: 107, already_revoked: false }),
})

void new Action({
  name: 'TokenRevokeWithRequest',
  method: 'POST',
  notice: (result, request) => request.get('quiet') ? '' : `Token ${result.id} revoked`,
  async handle() {
    return { id: 107 }
  },
})

void new Action({
  name: 'TokenRevokeTypo',
  method: 'POST',
  // @ts-expect-error - the handler returns no `revoked` field.
  notice: result => result.revoked ? 'Revoked' : '',
  handle: () => ({ id: 107, already_revoked: false }),
})

void new Action({
  name: 'TokenRevokeNumber',
  method: 'POST',
  // @ts-expect-error - a notice is words, not a number.
  notice: () => 107,
  handle: () => ({ id: 107 }),
})

// ── next: where the form goes, told only what was accomplished ─────────────

/*
 * A handler that refuses with `refuse()` and otherwise answers with data:
 * `next` and `notice` run only for the data, and say so in their types.
 */
// eslint-disable-next-line pickier/no-unused-vars
declare function refuseForTest(message: string): import('@stacksjs/actions').RefusalResponse

void new Action({
  name: 'PlaceOrderNext',
  method: 'POST',
  handle: (request) => {
    if (!request.get('cart'))
      return refuseForTest('Your cart is empty.')

    return { ok: true, order_id: 42 }
  },
  next: result => `/orders/${result.order_id}`,
  notice: result => `Order ${result.order_id} placed`,
})

void new Action({
  name: 'PlaceOrderNextTypo',
  method: 'POST',
  // @ts-expect-error - the handler's data has no `id`.
  next: result => `/orders/${result.id}`,
  handle: () => ({ ok: true, order_id: 42 }),
})

void new Action({
  name: 'PlaceOrderNextNumber',
  method: 'POST',
  // @ts-expect-error - a page is a path, not a number.
  next: () => 42,
  handle: () => ({ ok: true }),
})

// ── method: every verb the router can register an action under ───────────

/*
 * `route.options('/*', 'Actions/CorsPreflightAction')` and
 * `route.match(['HEAD'], ...)` both register an action, so the action has to
 * be able to say so. `method` used to stop at DELETE, and an app declaring its
 * CORS preflight action with `method: 'OPTIONS'` failed typecheck.
 */
void new Action({
  name: 'CorsPreflight',
  method: 'OPTIONS',
  apiResponse: false,
  handle: () => new Response(null, { status: 204 }),
})

void new Action({
  name: 'HealthHead',
  method: 'HEAD',
  handle: () => new Response(null, { status: 200 }),
})

void new Action({
  name: 'NotAVerb',
  // @ts-expect-error - not a method the router registers.
  method: 'FETCH',
  handle: () => ({ ok: true }),
})

void new Action({
  name: 'NoTrace',
  // @ts-expect-error - the router has no TRACE or CONNECT route.
  method: 'TRACE',
  handle: () => ({ ok: true }),
})

// ── typed dependencies (`this.deps`, `.deps`, `overrideDependencies`) ────

const DepsAction = new Action({
  name: 'DepsAction',
  dependencies: () => ({
    mailer: { send: (to: string) => to.length },
    limit: 10,
  }),
  handle() {
    const sent: number = this.deps.mailer.send('a@b.com')
    const limit: number = this.deps.limit
    return { sent, limit }
  },
})

export const depsLimitCheck: number = DepsAction.deps.limit
DepsAction.overrideDependencies({ limit: 20 })

export function badDepsUsage(): void {
  // @ts-expect-error `limit` must be a number, not a string
  DepsAction.overrideDependencies({ limit: 'twenty' })

  // @ts-expect-error `unknownDep` is not in the declared dependency bag
  DepsAction.overrideDependencies({ unknownDep: true })
}

// ── ExtractParams edge cases (optional, scoped, regex, mixed) ─────────────

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
type Assert<T extends true> = T

export type OptionalParamCheck = Assert<Equal<
  import('@stacksjs/types').ExtractParams<'/posts/{slug?}'>,
  { slug?: string }
>>
export type ScopedParamCheck = Assert<Equal<
  import('@stacksjs/types').ExtractParams<'/posts/{post:slug}'>,
  { post: string }
>>
export type MixedParamCheck = Assert<Equal<
  import('@stacksjs/types').ExtractParams<'/users/:id/posts/{postId}'>,
  { id: string, postId: string }
>>

// ── inline request.validate(rules), header(key, default), whenHas ─────────

export async function typedRequestHelpers(
  req: import('@stacksjs/types').RequestInstance<{ title: string, views: number }, { id: string }>,
): Promise<void> {
  const validated = await req.validate({
    email: { rule: schema.string().required() },
    nickname: { rule: schema.string() },
  })
  const email: string = validated.email
  const nickname: string | undefined = validated.nickname

  const headerWithDefault: string = req.header('x-req-id', 'fallback')
  const headerNullable: string | null = req.header('x-req-id')

  req.whenHas('views', (value) => {
    const n: number = value
    void n
  })

  // @ts-expect-error `email` is string, not number
  const wrongEmail: number = validated.email
  void email
  void nickname
  void headerWithDefault
  void headerNullable
  void wrongEmail
}

// ── model: defineModel() body inference & contextual validationResponse ───

interface FakeArticleModel {
  readonly name: 'Article'
  readonly find: (id: number | string) => {
    readonly getAttributes: () => {
      id: number
      title: string
      status: 'draft' | 'published'
      views: number | null
    }
  } | undefined
}

declare const ArticleModel: FakeArticleModel

export const modelBackedAction = new Action({
  name: 'UpdateArticle',
  path: '/articles/{articleId}',
  model: ArticleModel,
  validationResponse(errors, request) {
    // Request is contextually typed with path params and Stacks macros — no `: Request` needed.
    const articleId: string = request.params.articleId
    const expectsJson: boolean = request.expectsJson()
    return new Response(JSON.stringify({ articleId, expectsJson, errors }), { status: 422 })
  },
  async handle(request) {
    const title: string = request.get('title')
    const status: 'draft' | 'published' = request.get('status')
    const views: number | null = request.get('views')
    const articleId: string = request.params.articleId
    // @ts-expect-error `title` is string, not number
    const badTitle: number = request.get('title')
    void badTitle
    return { title, status, views, articleId }
  },
})

export const modelPlusValidationsAction = new Action({
  name: 'PublishArticle',
  path: '/articles/{articleId}',
  model: ArticleModel,
  validations: {
    notifySubscribers: { rule: schema.boolean().required() },
    note: { rule: schema.string() },
  },
  async handle(request) {
    const title: string = request.get('title')
    const notifySubscribers: boolean = request.get('notifySubscribers')
    // Optional field with a non-nullable default strips `undefined`
    const noteOrDefault: string = request.get('note', 'none')
    // Readonly `as const` arrays work with `only` / `except`
    const picked = request.only(['title', 'notifySubscribers'] as const)
    const pickedTitle: string = picked.title
    // Path params work with typed casting helpers and `whenHas` / `whenMissing`
    const idInt: number = request.integer('articleId')
    request.whenMissing('note', () => {}, (existing) => {
      const _maybeNote: string | undefined = existing
      void _maybeNote
    })
    const authHeader: string | null = request.header('authorization')
    const reqId: string = request.header('x-request-id', 'generated')
    return { title, notifySubscribers, noteOrDefault, pickedTitle, idInt, authHeader, reqId }
  },
})

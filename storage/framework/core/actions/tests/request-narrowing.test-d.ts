/**
 * What a request knows about its fields, and what `model:` teaches an action's
 * request about them.
 *
 * These were assertions on the source text of `request.ts` and `action.ts`
 * (`toContain('only<K extends keyof TFields & string>(keys: K[])')`), so
 * rewording a declaration failed them and a declaration that no longer
 * narrowed would not have. The compiler checks the behavior instead.
 *
 * Checked by `bun run typecheck`; nothing here executes.
 */

import type { RequestInstance, SafeData } from '@stacksjs/types'
import { Action } from '@stacksjs/actions'
import { defineModel, observe } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
type Expect<T extends true> = T

interface PostFields extends Record<string, any> {
  title: string
  views: number
}
// An interface that extends a record keeps its index signature, so name the keys alone.
type Fields = Pick<PostFields, 'title' | 'views'>

declare const request: RequestInstance<Fields>
declare const routed: RequestInstance<Fields, { postId: string }>
declare const bare: RequestInstance
declare const keys: readonly ('title')[]

// ── get() and input() answer the field's own type ─────────────────────────

const title = request.get('title')
const views = request.input('views')
const defaulted = request.get('views', 1)
const param = routed.get('postId')
export type Reads = [
  Expect<Equal<typeof title, string>>,
  Expect<Equal<typeof views, number>>,
  Expect<Equal<typeof defaulted, number>>,
  Expect<Equal<typeof param, string>>,
]

// ── only() and except() keep or drop exactly the keys they are given ──────

const only = request.only(['title'])
const onlyReadonly = request.only(keys)
const except = request.except(['title'])
export type Subsets = [
  Expect<Equal<typeof only, Pick<Fields, 'title'>>>,
  Expect<Equal<typeof onlyReadonly, Pick<Fields, 'title'>>>,
  Expect<Equal<typeof except, Omit<Fields, 'title'>>>,
]

// @ts-expect-error `slug` is not a field
request.only(['slug'])
// @ts-expect-error `slug` is not a field
request.except(['slug'])

// ── the casting methods take a field or a path parameter, nothing else ────

const casts = [request.string('title'), request.integer('views'), request.float('views'), request.boolean('title'), routed.string('postId')] as const
export type Casts = Expect<Equal<typeof casts, readonly [string, number, number, boolean, string]>>

// @ts-expect-error `slug` is not a field
request.string('slug')
// @ts-expect-error `slug` is not a field
request.integer('slug')
// @ts-expect-error `slug` is not a field
request.float('slug')
// @ts-expect-error `slug` is not a field
request.boolean('slug')

// ── has() stays open: callers ask about query keys no model declares ──────

const asked: boolean = request.has('utm_source') && request.has(['title', 'utm_source']) && request.filled('title') && request.missing('page') && request.hasAny(['title', 'page'])
void asked

// ── safe() narrows the same way ───────────────────────────────────────────

const safe = request.safe()
const safeTitle = safe.get('title')
const safeOnly = safe.only(['views'])
export type Safe = [
  Expect<Equal<typeof safe, SafeData<Fields>>>,
  Expect<Equal<typeof safeTitle, string>>,
  Expect<Equal<typeof safeOnly, Pick<Fields, 'views'>>>,
]

// @ts-expect-error `slug` is not a field
safe.get('slug')

// ── a request nobody described accepts any key ────────────────────────────

bare.only(['anything'])
bare.string('anything')

// ── model: a defineModel() return types the request's body ────────────────

const Article = defineModel({
  name: 'Article',
  table: 'articles',
  attributes: {
    title: { fillable: true, validation: { rule: schema.string().required() } },
    views: { fillable: true, validation: { rule: schema.number().required() } },
  },
} as const)

void new Action({
  name: 'StoreArticle',
  model: Article,
  handle(fromModel) {
    const heading: string = fromModel.get('title')
    const count: number = fromModel.get('views')
    // @ts-expect-error `title` is a string, which only the model could say
    const wrong: number = fromModel.get('title')
    // @ts-expect-error the model has no such attribute
    fromModel.only(['slug'])
    return { heading, count, wrong }
  },
})

// A model named by an unregistered string stays open.
void new Action({
  name: 'StoreByUnknownName',
  model: 'Article',
  handle(open) {
    const anything: number = open.get('title')
    open.only(['slug'])
    return { anything }
  },
})

// A registered app/default model name string narrows the request directly from app/Models.
void new Action({
  name: 'StoreUserByName',
  model: 'User',
  async handle(req) {
    const email: string = req.get('email')
    const jsonEmail: string = req.getJsonBody().email
    const parsedJson = await req.json()
    const parsedEmail: string = parsedJson.email
    const picked = req.only(['email', 'name'])
    const pickedEmail: string = picked.email
    const boundUser = req.getModel('user')
    const boundEmail: string | undefined = boundUser?.email
    const directBoundEmail: string | undefined = req.boundModels?.user?.email
    // @ts-expect-error `User` has no `nonexistent` attribute
    req.only(['nonexistent'])
    // @ts-expect-error `email` is a string on User
    const wrongEmail: number = req.get('email')
    return { email, jsonEmail, parsedEmail, pickedEmail, boundEmail, directBoundEmail, wrongEmail }
  },
})

// Bare RequestInstance keeps `await request.json()` as `unknown` so non-object JSON stays valid.
export async function bareJsonStaysUnknown(req: RequestInstance): Promise<void> {
  const payload = await req.json()
  const _isUnknown: Expect<Equal<typeof payload, unknown>> = true
  void _isUnknown
}

// RequestInstance<typeof Model> and RequestInstance<'ModelName'> narrow automatically.
export function modelParameterizedRequests(
  byObject: RequestInstance<typeof Article>,
  byName: RequestInstance<'User'>,
): void {
  const title: string = byObject.get('title')
  const jsonTitle: string = byObject.getJsonBody?.().title ?? ''
  // @ts-expect-error `slug` is not an attribute on Article
  byObject.only(['slug'])

  const userEmail: string = byName.get('email')
  const userJsonEmail: string = byName.getJsonBody?.().email ?? ''
  // @ts-expect-error `nonexistent` is not an attribute on User
  byName.only(['nonexistent'])

  void [title, jsonTitle, userEmail, userJsonEmail]
}

// String-named observe() narrows hook argument directly from app/Models via ModelFieldsRegistry.
export function stringNamedModelObserver(): void {
  observe('User', {
    creating(user) {
      const email: string = user.email
      // @ts-expect-error User has no `nonexistentField`
      void user.nonexistentField
      void email
    },
  })
}

// SearchEngineDriver narrows search() and getDocument() hits directly from searchable app/Models.
export async function searchIndexModelNarrowing(
  engine: import('@stacksjs/types').SearchEngineDriver,
): Promise<void> {
  const posts = await engine.search('posts', { q: 'stacks' })
  const firstTitle: string | undefined = posts.hits[0]?.title
  // @ts-expect-error Post document has no `nonexistentField`
  void posts.hits[0]?.nonexistentField

  const doc = await engine.getDocument('posts', 1)
  const docTitle: string = doc.title
  // @ts-expect-error Post document has no `nonexistentField`
  void doc.nonexistentField

  // Explicit generic override still wins
  const custom = await engine.search<{ customScore: number }>('posts', { q: 'hi' })
  const score: number | undefined = custom.hits[0]?.customScore

  // Ad-hoc index stays open as Record<string, unknown>
  const adhoc = await engine.search('custom_ephemeral_index', { q: 'x' })
  const adhocHit: Record<string, unknown> | undefined = adhoc.hits[0]

  void [firstTitle, docTitle, score, adhocHit]
}

// Model.search() returns typed model/projected hits, and incrementEach/decrementEach restrict to numeric columns.
const SearchablePost = defineModel({
  name: 'SearchablePost',
  table: 'searchable_posts',
  traits: {
    useSearch: {
      searchable: ['title'],
      displayable: ['id', 'title', 'views'],
      filterable: ['views'],
      sortable: ['views'],
    },
  },
  attributes: {
    title: { type: 'string', fillable: true },
    views: { type: 'number', fillable: true },
  },
} as const)

const ProjectedPost = defineModel({
  name: 'ProjectedPost',
  table: 'projected_posts',
  traits: {
    useSearch: {
      shape: () => ({ id: 1, headline: 'hi' }),
    },
  },
  attributes: {
    title: { type: 'string', fillable: true },
  },
} as const)

export async function modelSearchAndNumericCounterChecks(): Promise<void> {
  const hits = await SearchablePost.search('stacks').get()
  const hitTitle: string | undefined = hits[0]?.title
  const hitViews: number | undefined = hits[0]?.views
  // @ts-expect-error SearchablePost has no `nonexistent` attribute
  void hits[0]?.nonexistent

  const page = await SearchablePost.search('stacks').paginate(10, 1)
  const pageHitTitle: string | undefined = page.hits[0]?.title

  const raw = await SearchablePost.search('stacks').raw()
  const rawTitle: string | undefined = raw.hits[0]?.title

  const projectedHits = await ProjectedPost.search('stacks').get()
  const headline: string | undefined = projectedHits[0]?.headline
  // @ts-expect-error projected hit has `headline`, not `title`
  void projectedHits[0]?.title

  await SearchablePost.incrementEach({ views: 1 })
  await SearchablePost.query().decrementEach({ views: 1 })
  // @ts-expect-error `title` is a string column and cannot be incremented
  await SearchablePost.incrementEach({ title: 1 })
  // @ts-expect-error `title` is a string column and cannot be decremented
  await SearchablePost.query().decrementEach({ title: 1 })

  void [hitTitle, hitViews, pageHitTitle, rawTitle, headline]
}

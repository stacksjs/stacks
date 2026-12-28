// eslint-disable-next-line pickier/no-import-dist
import { schema } from '../../validation/dist'
// eslint-disable-next-line pickier/no-import-dist
import { defineModel } from '../dist/define-model'
// eslint-disable-next-line pickier/no-import-dist
import type { ModelWritesWait } from '../dist/define-model'
// eslint-disable-next-line pickier/no-import-dist
import type { ModelRow, SerializedModelRow } from '../dist/model-types'

type Equal<TLeft, TRight> =
  (<T>() => T extends TLeft ? 1 : 2) extends
  (<T>() => T extends TRight ? 1 : 2)
    ? true
    : false
type Expect<T extends true> = T
type IsAny<T> = 0 extends (1 & T) ? true : false

const Article = defineModel({
  name: 'Article',
  table: 'articles',
  traits: { useTimestamps: true },
  attributes: {
    title: { fillable: true, validation: { rule: schema.string() } },
    views: { fillable: true, validation: { rule: schema.number() } },
    rating: { fillable: true, nullable: true, validation: { rule: schema.number() } },
    published: { fillable: true, validation: { rule: schema.boolean() } },
    status: { fillable: true, validation: { rule: schema.enum(['draft', 'published']) } },
  },
})

Article.where('title', 'Typed')
Article.where('views', '>=', 10)
Article.orWhere('published', true)
Article.whereIn('status', ['draft', 'published'])
Article.whereNotIn('views', [0, 1])
Article.whereBetween('views', [1, 10])
Article.whereNotBetween('rating', [1, null])
Article.whereNull('rating')
Article.whereNotNull('title')
Article.whereLike('title', '%typed%')
Article.whereTitle('Typed')
Article.whereViews(10)
Article.orderBy('views', 'desc')
Article.orderByDesc('created_at')
Article.latest('created_at')
Article.oldest('views')

Article.query()
  .where('status', 'published')
  .orWhere('views', '>', 100)
  .whereIn('views', [100, 200])
  .whereBetween('rating', [4, 5])
  .orderByAsc('title')
  .take(10)
  .skip(5)

// @ts-expect-error unknown columns never enter a query
Article.where('missing', 'value')
// @ts-expect-error operators are a closed literal union
Article.where('views', 'contains', 1)
// @ts-expect-error where values follow the selected column
Article.where('views', 'many')
// @ts-expect-error whereIn values follow the selected column
Article.whereIn('status', ['archived'])
// @ts-expect-error ranges follow the selected column
Article.whereBetween('views', [1, '10'])
// @ts-expect-error dynamic where methods retain value types
Article.wherePublished(1)
// @ts-expect-error ordering is constrained to model columns
Article.orderBy('missing')

async function queryResultContracts(): Promise<void> {
  const found = await Article.find(1)

  if (found) {
    const title: string = found.title
    const views: number = found.get('views')
    const rating: number | null = found.rating
    const id: number = found.id
    void [title, views, rating, id]

    found.set('status', 'published')
    found.set('rating', null)
    // @ts-expect-error instance setters retain enum literals
    found.set('status', 'archived')
    // @ts-expect-error instance getters reject unknown columns
    found.get('missing')
  }

  const required = await Article.findOrFail('article-id')
  const requiredTitle: string = required.title

  const many = await Article.findMany([1, '2'])
  const all = await Article.all()
  const first = await Article.first()
  const last = await Article.last()
  const sole = await Article.query().sole()
  const rows = await Article.where('published', true).get()

  const manyTitle: string = many[0]!.title
  const allViews: number = all[0]!.views
  const firstTitle: string | undefined = first?.title
  const lastTitle: string | undefined = last?.title
  const soleStatus: 'draft' | 'published' = sole.status
  const rowPublished: boolean = rows[0]!.published

  const projected = await Article.select('title', 'status').firstOrFail()
  const projectedTitle: string = projected.title
  const projectedStatus: 'draft' | 'published' = projected.get('status')
  // @ts-expect-error unselected proxy properties are absent
  projected.views
  // @ts-expect-error unselected columns cannot be read through get
  projected.get('published')

  const chainedProjection = await Article.where('published', true).select('views').first()
  const chainedViews: number | undefined = chainedProjection?.views
  // @ts-expect-error selected queries remain narrowed through chaining
  chainedProjection?.title

  const titles: string[] = await Article.pluck('title')
  const ratings: (number | null)[] = await Article.where('published', true).pluck('rating')
  const maxTitle: string | null = await Article.max('title')
  const minViews: number | null = await Article.min('views')
  const average: number = await Article.avg('views')
  const total: number = await Article.sum('rating')
  const count: number = await Article.count()
  const exists: boolean = await Article.exists()
  const doesntExist: boolean = await Article.where('views', 0).doesntExist()

  // @ts-expect-error avg only accepts numeric columns
  await Article.avg('title')
  // @ts-expect-error sum only accepts numeric columns
  await Article.sum('status')

  const page = await Article.paginate(25, 2)
  const pageTitle: string = page.data[0]!.title
  const totalRows: number = page.total
  const hasMore: boolean = page.has_more_pages

  const builderPage = await Article.where('status', 'draft').paginate(2, 25)
  const builderPageTitle: string = builderPage.data[0]!.get('title')

  const noAny = null as unknown as IsAny<typeof required.title>
  const noAnyCheck: false = noAny

  void [
    requiredTitle,
    manyTitle,
    allViews,
    firstTitle,
    lastTitle,
    soleStatus,
    rowPublished,
    projectedTitle,
    projectedStatus,
    chainedViews,
    titles,
    ratings,
    maxTitle,
    minViews,
    average,
    total,
    count,
    exists,
    doesntExist,
    pageTitle,
    totalRows,
    hasMore,
    builderPageTitle,
    noAnyCheck,
  ]
}

type QueryContractReturnsVoid = Expect<Equal<ReturnType<typeof queryResultContracts>, Promise<void>>>

// A read answers where it is written, so the un-awaited form is typed as the
// awaited one is.
function readsAnswerInPlace(): void {
  const user = Article.where('title', 'like', '%typed%').orderByDesc('created_at').first()
  const title: string | undefined = user?.title
  const required: string = Article.findOrFail(1).title
  const count: number = Article.count()
  const exists: boolean = Article.where('published', true).exists()
  const titles: string[] = Article.all().map(article => article.title)
  const page = Article.paginate(10)
  const firstOnPage: string | undefined = page.data[0]?.title
  const total: number = page.total
  // @ts-expect-error a read is the value, not a promise of it
  Article.count().then(() => {})
  void [title, required, count, exists, titles, firstOnPage, total]
}

type ReadsAnswerInPlaceReturnsVoid = Expect<Equal<ReturnType<typeof readsAnswerInPlace>, void>>
type CountIsANumber = Expect<Equal<ReturnType<typeof Article.count>, number>>

// A write answers in place as well, on a model that declares nothing to wait
// for. `Article` declares timestamps only.
function writesAnswerInPlace(): void {
  const created = Article.create({ title: 'Typed', views: 1, published: true, status: 'draft' })
  const createdTitle: string = created.title
  const updated = Article.update(1, { views: 2 })
  const updatedViews: number | undefined = updated?.views
  const deleted: boolean = Article.delete(1)
  const saved = created.save()
  const savedTitle: string = saved.title
  // @ts-expect-error a write on this model is the row, not a promise of it
  Article.create({ title: 'Typed', views: 1, published: true, status: 'draft' }).then(() => {})
  void [createdTitle, updatedViews, deleted, savedTitle]
}

type WritesAnswerInPlaceReturnsVoid = Expect<Equal<ReturnType<typeof writesAnswerInPlace>, void>>
type ArticleWritesDoNotWait = Expect<Equal<ModelWritesWait<typeof Article>, false>>

// A model that declares work its writes have to wait for returns a promise
// from every one of them: a soft delete, an audit or activity trail, a setter
// or a hook that is `async`.
const Archived = defineModel({
  name: 'ArchivedArticle',
  table: 'archived_articles',
  traits: { useSoftDeletes: true },
  attributes: { title: { fillable: true, validation: { rule: schema.string() } } },
})
const Hashed = defineModel({
  name: 'HashedArticle',
  table: 'hashed_articles',
  attributes: { title: { fillable: true, validation: { rule: schema.string() } } },
  set: { title: async (attributes: Record<string, unknown>) => String(attributes.title).trim() },
})
// Lifecycle events, the search index and a setter that answers in place are
// not that: the events are heard in place and the index is updated after.
const Observed = defineModel({
  name: 'ObservedArticle',
  table: 'observed_articles',
  traits: { observe: true, useSearch: { searchable: ['title'] } },
  attributes: { title: { fillable: true, validation: { rule: schema.string() } } },
  set: { title: (attributes: Record<string, unknown>) => String(attributes.title).trim() },
})

async function writesThatWait(): Promise<void> {
  const created = await Archived.create({ title: 'Typed' })
  const title: string = created.title
  const found = Archived.find(1)
  const readTitle: string | undefined = found?.title
  // @ts-expect-error a write on a model with soft deletes is a promise: the row is not here yet
  Archived.create({ title: 'Typed' }).title
  void [title, readTitle]
}

function observedWritesAnswerInPlace(): void {
  const title: string = Observed.create({ title: 'Typed' }).title
  void title
}

type WritesThatWaitReturnsPromise = Expect<Equal<ReturnType<typeof writesThatWait>, Promise<void>>>
type ObservedWritesAnswerInPlaceReturnsVoid = Expect<Equal<ReturnType<typeof observedWritesAnswerInPlace>, void>>
type SoftDeleteWritesWait = Expect<Equal<ModelWritesWait<typeof Archived>, true>>
type SetterWritesWait = Expect<Equal<ModelWritesWait<typeof Hashed>, true>>
type ObservedWritesDoNotWait = Expect<Equal<ModelWritesWait<typeof Observed>, false>>
type SoftDeleteCreateIsAPromise = Expect<ReturnType<typeof Archived.create> extends Promise<unknown> ? true : false>
type SoftDeleteUpdateIsAPromise = Expect<ReturnType<typeof Archived.update> extends Promise<unknown> ? true : false>
type SoftDeleteDeleteIsAPromise = Expect<Equal<ReturnType<typeof Archived.delete>, Promise<boolean>>>
type SoftDeleteSaveIsAPromise = Expect<ReturnType<NonNullable<ReturnType<typeof Archived.find>>['save']> extends Promise<unknown> ? true : false>
type SetterCreateIsAPromise = Expect<ReturnType<typeof Hashed.create> extends Promise<unknown> ? true : false>
type ObservedDeleteIsABoolean = Expect<Equal<ReturnType<typeof Observed.delete>, boolean>>
// Reads never wait, whatever the model declares.
type SoftDeleteCountIsANumber = Expect<Equal<ReturnType<typeof Archived.count>, number>>

// Static helpers (`chunkById`, `lazy`, `whereAny`, `onWriteConnection`, `useReadReplica`, `cursorPaginate`) stay narrow, not `any`
async function staticHelpersStayNarrow(): Promise<void> {
  await Article.chunkById(50, (items) => {
    const firstTitle: string | undefined = items[0]?.title
    // @ts-expect-error — unknown attribute on chunkById item
    items[0]?.nonexistent
    void firstTitle
  }, 'id')

  // @ts-expect-error — unknown cursor column on chunkById
  await Article.chunkById(50, () => {}, 'bogus_col')

  for await (const row of Article.lazy(25)) {
    const t: string = row.title
    // @ts-expect-error — unknown attribute on lazy() row
    row.nonexistent
    void t
  }

  const fromPrimary = Article.onWriteConnection().where('published', true).first()
  const fromReplica = Article.useReadReplica().where('views', '>', 0).first()
  const pTitle: string | undefined = fromPrimary?.title
  const rViews: number | undefined = fromReplica?.views
  void [pTitle, rViews]

  Article.whereAny(['title', 'status'], 'like', '%a%')
  // @ts-expect-error — unknown column in whereAny
  Article.whereAny(['bogus'], '=', 'x')

  // @ts-expect-error — unknown column in cursorPaginate
  Article.cursorPaginate(10, null, 'bogus_col')
}

type StaticHelpersStayNarrow = Expect<Equal<ReturnType<typeof staticHelpersStayNarrow>, Promise<void>>>

// Scopes, relation aggregates, casts, accessors, and SerializedModelRow
const ScopedPost = defineModel({
  name: 'ScopedPost',
  table: 'scoped_posts',
  traits: {
    useTimestamps: true,
    optimisticLocking: true,
    belongsToTenant: true,
  },
  hasMany: { comments: 'Comment' },
  attributes: {
    title: { fillable: true, validation: { rule: schema.string() } },
    secretNote: { fillable: true, hidden: true, validation: { rule: schema.string() } },
    publishedAt: { fillable: true, validation: { rule: schema.string() } },
  },
  casts: {
    publishedAt: 'datetime',
  },
  get: {
    displayTitle: (attrs: Record<string, unknown>) => String(attrs.title ?? ''),
  },
  scopes: {
    minViews: (q: any, min: number) => q.where('id', '>=', min),
  },
} as const)

type ScopedPostRow = ModelRow<typeof ScopedPost>
type ScopedPostSerialized = SerializedModelRow<typeof ScopedPost>
type VersionFieldIsNumber = Expect<Equal<ScopedPostRow['version'], number>>
type CastFieldIsDate = Expect<Equal<ScopedPostRow['publishedAt'], Date>>
type AccessorFieldIsString = Expect<Equal<ScopedPostRow['displayTitle'], string>>
type SecretHiddenInSerialized = Expect<Equal<'secretNote' extends keyof ScopedPostSerialized ? true : false, false>>

function scopeAndAggregateInference(): void {
  ScopedPost.scope('minViews', 10).get()
  ScopedPost.minViews(10).get()
  // @ts-expect-error scope argument must be number
  ScopedPost.scope('minViews', 'ten')
  // @ts-expect-error direct scope method retains argument types
  ScopedPost.minViews('ten')

  const counted = ScopedPost.withCount('comments').first()
  const countVal: number | undefined = counted?.comments_count
  const aliased = ScopedPost.withCount('comments as total_comments').first()
  const aliasedVal: number | undefined = aliased?.total_comments
  const existsRow = ScopedPost.withExists('comments').first()
  const existsVal: boolean | undefined = existsRow?.comments_exists
  const summed = ScopedPost.withSum('comments', 'likes').first()
  const sumVal: number | null | undefined = summed?.comments_sum_likes
  void [countVal, aliasedVal, existsVal, sumVal]
}

void (0 as unknown as [
  QueryContractReturnsVoid,
  StaticHelpersStayNarrow,
  VersionFieldIsNumber,
  CastFieldIsDate,
  AccessorFieldIsString,
  SecretHiddenInSerialized,
  typeof scopeAndAggregateInference,
])

// A projected row still filters on the full table with column-specific values.
type MenuRow = { id: number, name: string, price: number }
declare const dishes: import('../dist/types').SelectedQuery<MenuRow, MenuRow, 'name'>
const filteredDishes = dishes.where('price', '>', 200).where('name', 'Soup')
type FilteredDishes = Expect<Equal<typeof filteredDishes, typeof dishes>>
// @ts-expect-error An unknown menu column cannot become a filter.
dishes.where('cost', 200)
// @ts-expect-error The price predicate takes numeric cents.
dishes.where('price', '200')
// @ts-expect-error Operator predicates must match the column type too.
dishes.where('name', '=', 200)
dishes.whereRef('price', '>', 'id')
// @ts-expect-error Unknown right-hand column in whereRef is rejected.
dishes.whereRef('price', '>', 'nonexistent')
dishes.whereAny(['name'], 'Soup')
// @ts-expect-error Wrong value type for whereAny column is rejected.
dishes.whereAny(['price'], 'expensive')
dishes.having('price', '>', 100)
// @ts-expect-error Wrong value type for having column is rejected.
dishes.having('price', '>', '100')

// Null-only factories fall through to validation.rule as nullable, and Model.observe / static delegates are narrowly typed.
const NullFactoryItem = defineModel({
  name: 'NullFactoryItem',
  table: 'null_factory_items',
  primaryKey: 'id',
  autoIncrement: true,
  traits: {
    useApi: {
      uri: 'null-factory-items',
      routes: ['index', 'show', 'store', 'update', 'destroy'],
    },
  },
  attributes: {
    title: {
      required: true,
      fillable: true,
      validation: { rule: schema.string() },
    },
    parentId: {
      fillable: true,
      validation: { rule: schema.number() },
      factory: (): null => null,
    },
    views: {
      fillable: true,
      validation: { rule: schema.number() },
    },
  },
} as const)

NullFactoryItem.where('parentId', 42)
NullFactoryItem.where('parentId', null)
// @ts-expect-error String value rejected for nullable numeric attribute with null-only factory.
NullFactoryItem.where('parentId', 'not-a-number')

// Model.observe contextually types every lifecycle hook parameter without annotations.
NullFactoryItem.observe({
  created(item) {
    const _title: string = item.title
    const _parent: number | null = item.parentId
    void [_title, _parent]
  },
  updating(item) {
    return item.views >= 0
  },
})

// Static query/value delegates infer column types and builder context without annotations.
const firstTitle: string | null = NullFactoryItem.value('title')
const soleViews: number | null = NullFactoryItem.soleValue('views')
const soleItem = NullFactoryItem.findSole(1)
const _soleItemTitle: string = soleItem.title
NullFactoryItem.when(true, (q) => q.where('views', '>', 0))
NullFactoryItem.incrementEach({ views: 1 })
// @ts-expect-error Unknown column rejected on Model.value().
NullFactoryItem.value('nonexistent')
// @ts-expect-error Unknown column rejected on Model.incrementEach().
NullFactoryItem.incrementEach({ nonexistent: 1 })

// Chained query builder preserves Stacks extensions, scopes, and withCount/withSum extra fields.
const ChainedArticle = defineModel({
  name: 'ChainedArticle',
  table: 'chained_articles',
  hasMany: { comments: 'Comment' },
  scopes: {
    popular: (q: any, minViews: number) => q.where('views', '>=', minViews),
  },
  attributes: {
    title: { required: true, fillable: true, validation: { rule: schema.string() } },
    views: { required: true, fillable: true, validation: { rule: schema.number() } },
  },
} as const)

const chainedTitle: string | null = ChainedArticle.where('views', '>', 5).lockForUpdate().value('title')
const chainedWithCount = ChainedArticle
  .where('views', '>', 5)
  .popular(10)
  .withCount('comments')
  .orderBy('views', 'desc')
  .whereHas('comments')
  .first()
const _chainedCount: number | undefined = chainedWithCount?.comments_count
const _chainedArticleTitle: string | undefined = chainedWithCount?.title
const maybeMin: number | undefined = 10
ChainedArticle.where('views', '>', 0).when(maybeMin, (q, min) => {
  const _narrowMin: number = min
  void _narrowMin
  return q.where('views', '>=', min)
})
ChainedArticle.where('views', '>', 0).incrementEach({ views: 1 })
// @ts-expect-error Unknown column rejected on chained .value()
ChainedArticle.where('views', '>', 0).value('nonexistent')
// @ts-expect-error Wrong argument type rejected on chained direct scope
ChainedArticle.where('views', '>', 0).popular('ten')
void [firstTitle, soleViews, _soleItemTitle, chainedTitle, _chainedCount, _chainedArticleTitle]

// Invalid useApi route literal is rejected at compile time.
defineModel({
  name: 'BadApiRouteModel',
  table: 'bad_api_route_models',
  traits: {
    useApi: {
      uri: 'bad',
      // @ts-expect-error Unknown API route name rejected.
      routes: ['index', 'bogus'],
    },
  },
  attributes: {
    name: { fillable: true, validation: { rule: schema.string() } },
  },
} as const)

declare const menuRequest: import('@stacksjs/types').RequestInstance<MenuRow>
const modelValidation = menuRequest.validate()
const namedValidation = menuRequest.validate({ name: 'required' })
const inlineValidation = menuRequest.validate({
  quantity: { rule: { __isRequired: true, validate: (value: number) => value > 0 } },
  note: { rule: { validate: (value: string) => value.length < 200 } },
})
type ModelValidation = Expect<Equal<typeof modelValidation, Promise<MenuRow>>>
type NamedValidation = Expect<Equal<typeof namedValidation, Promise<MenuRow>>>
type Quantity = Expect<Equal<Awaited<typeof inlineValidation>['quantity'], number>>
type OptionalNote = Expect<Equal<Awaited<typeof inlineValidation>['note'], string | undefined>>

// whereNotNull narrows nullable columns on records, pluck, and soleValue,
// respects select projections, and widens back after orWhere*.
function whereNotNullAndCastsNarrowing(): void {
  const rated = Article.whereNotNull('rating').firstOrFail()
  const strictRating: number = rated.rating
  type RatedIsNumber = Expect<Equal<typeof rated.rating, number>>

  const pluckedRatings = Article.whereNotNull('rating').pluck('rating')
  type PluckedRatingsAreNumbers = Expect<Equal<typeof pluckedRatings, number[]>>

  const soleRating = Article.whereNotNull('rating').soleValue('rating')
  type SoleRatingIsNumber = Expect<Equal<typeof soleRating, number>>

  const selectedWithNonNull = Article.whereNotNull('rating').select('title', 'rating').firstOrFail()
  type SelectedRatingIsNumber = Expect<Equal<typeof selectedWithNonNull.rating, number>>

  const unselectedAfterNonNull = Article.whereNotNull('rating').select('title').firstOrFail()
  // @ts-expect-error unselected column stays absent even after whereNotNull
  unselectedAfterNonNull.rating

  const afterOrWhere = Article.whereNotNull('rating').orWhere('published', true).firstOrFail()
  type OrWhereRestoresNull = Expect<Equal<typeof afterOrWhere.rating, number | null>>

  // Conditional whereNotNull inside when() compiles cleanly without leaking non-null outside.
  const maybeFiltered = Article.when(true, q => q.whereNotNull('rating')).firstOrFail()
  type ConditionalKeepsNull = Expect<Equal<typeof maybeFiltered.rating, number | null>>

  // Live query records reflect declared casts and get accessors.
  const post = ScopedPost.firstOrFail()
  const publishedDate: Date = post.publishedAt
  const displayTitle: string = post.displayTitle
  type LiveCastIsDate = Expect<Equal<typeof post.publishedAt, Date>>
  type LiveAccessorIsString = Expect<Equal<typeof post.displayTitle, string>>

  const projectedPost = ScopedPost.select('title').firstOrFail()
  const projectedTitle: string = projectedPost.title
  // @ts-expect-error cast does not re-expose unselected column
  projectedPost.publishedAt

  void (0 as unknown as [
    RatedIsNumber,
    PluckedRatingsAreNumbers,
    SoleRatingIsNumber,
    SelectedRatingIsNumber,
    OrWhereRestoresNull,
    ConditionalKeepsNull,
    LiveCastIsDate,
    LiveAccessorIsString,
    typeof strictRating,
    typeof publishedDate,
    typeof displayTitle,
    typeof projectedTitle,
  ])
}

void whereNotNullAndCastsNarrowing

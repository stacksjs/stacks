import type { Infer, IsRequired } from '@stacksjs/ts-validation'
import { defineFormRequest, FormRequest, parseTextInput, Rule, schema, validate, validateWithBag } from '../src'

type Equal<TLeft, TRight> =
  (<T>() => T extends TLeft ? 1 : 2) extends
  (<T>() => T extends TRight ? 1 : 2)
    ? true
    : false
type Expect<T extends true> = T

const status = schema.enum(['draft', 'published', 'archived'])
type Status = Infer<typeof status>
type StatusIsLiteralUnion = Expect<Equal<Status, 'draft' | 'published' | 'archived'>>

const tags = schema.array().each(schema.string())
type Tags = Infer<typeof tags>
type TagsAreStrings = Expect<Equal<Tags, string[]>>

const post = schema.object({
  title: schema.string(),
  views: schema.number(),
  published: schema.boolean(),
  status,
  tags,
})
type Post = Infer<typeof post>
type PostIsInferred = Expect<Equal<Post, {
  title: string
  views: number
  published: boolean
  status: 'draft' | 'published' | 'archived'
  tags: string[]
}>>

status.test('draft')
tags.test(['typed'])
post.test({ title: 'Typed', views: 1, published: true, status: 'published', tags: [] })

// @ts-expect-error enum validators reject values outside their literal list
status.test('deleted')
// @ts-expect-error array element types are inferred from each()
tags.test([123])
// @ts-expect-error object properties retain their validator output types
post.test({ title: 'Typed', views: '1', published: true, status: 'draft', tags: [] })

void (0 as unknown as StatusIsLiteralUnion)
void (0 as unknown as TagsAreStrings)
void (0 as unknown as PostIsInferred)

const lazyStatus = schema.enum(() => ['draft', 'published'] as const)
type LazyStatusIsLiteralUnion = Expect<Equal<Infer<typeof lazyStatus>, 'draft' | 'published'>>

const requiredTags = schema.array().required().min(1).unique().each(schema.string())
type RequiredTagsStillRequired = Expect<Equal<IsRequired<typeof requiredTags>, true>>

const requiredEnum = schema.enum(['a', 'b']).required().custom(v => v.length > 0, 'bad')
type RequiredEnumStillRequired = Expect<Equal<IsRequired<typeof requiredEnum>, true>>

export async function typedRequestValidate(req: Record<string, unknown>): Promise<void> {
  const data = await validate(req, {
    email: schema.string().required(),
    age: schema.number(),
    role: { rule: schema.enum(['admin', 'member']).required() },
  })
  const email: string = data.email
  const age: number | undefined = data.age
  const role: 'admin' | 'member' = data.role

  // @ts-expect-error email is required string, not number
  const wrongEmail: number = data.email
  // @ts-expect-error role is narrowed to 'admin' | 'member'
  const wrongRole: 'guest' = data.role

  const bagged = await validateWithBag('signup', req, {
    name: schema.string().required(),
  })
  const name: string = bagged.name

  void [email, age, role, wrongEmail, wrongRole, name]
}

void (0 as unknown as LazyStatusIsLiteralUnion)
void (0 as unknown as RequiredTagsStillRequired)
void (0 as unknown as RequiredEnumStillRequired)

class StoreArticleRequest extends FormRequest {
  rules() {
    return {
      title: schema.string().required(),
      views: schema.number(),
    }
  }
}

const QuickArticleRequest = defineFormRequest({
  rules: {
    slug: schema.string().required(),
    draft: schema.boolean(),
  },
})

export async function typedFormRequests(req: Record<string, unknown>): Promise<void> {
  const fromSubclass = await StoreArticleRequest.validate(req)
  const title: string = fromSubclass.title
  const views: number | undefined = fromSubclass.views
  // @ts-expect-error title is string, not number
  const badTitle: number = fromSubclass.title

  const fromDefined = await QuickArticleRequest.validate(req)
  const slug: string = fromDefined.slug
  const draft: boolean | undefined = fromDefined.draft
  // @ts-expect-error slug is required string
  const badSlug: boolean = fromDefined.slug

  const reqText: string = parseTextInput('hello', 'title', true)
  const optText: string | null = parseTextInput('hello', 'title')

  const quickInstance = new QuickArticleRequest(req)
  const guaranteedDraft: boolean = quickInstance.validated('draft', false)
  const rawSlug: string | undefined = quickInstance.get('slug')
  const rawSubset = quickInstance.only('slug', 'draft')
  const _rawSubsetCheck: Expect<Equal<typeof rawSubset, Partial<Record<'slug' | 'draft', unknown>>>> = true

  // Model-narrowed RequestInstance (interface all(), unknown jsonBody/formBody) is accepted directly
  const modelReq: import('@stacksjs/types').RequestInstance<'User'> = {} as never
  const validatedFromModelReq = await validate(modelReq, {
    email: schema.string().required(),
  })
  const modelReqEmail: string = validatedFromModelReq.email
  const formFromModelReq = await QuickArticleRequest.validate(modelReq)
  const formModelSlug: string = formFromModelReq.slug

  // Rule.unique / Rule.exists narrow columns and values from ModelSchema / DatabaseSchema
  const uniqueEmail = Rule.unique('users', 'email')
    .where('name', 'Ada')
    .whereNot('id', 1)
    .whereNull('disabled_at')
    .ignore(42, 'id')
  const existsTeam = Rule.exists('users', 'id').where((q) => {
    q.where('email', 'ada@example.com').whereNotNull('created_at')
  })
  // Ad-hoc tables not in schema still accept arbitrary columns
  const customRule = Rule.unique('custom_widgets', 'sku').where('active', true)

  // @ts-expect-error `users` has no `emial` column
  Rule.unique('users', 'emial')
  // @ts-expect-error `users` has no `ghost` column in where()
  Rule.unique('users', 'email').where('ghost', true)
  // @ts-expect-error `users.id` is number, not boolean
  Rule.exists('users', 'id').where('id', true)
  // @ts-expect-error `users` has no `uid` column in ignore()
  Rule.unique('users', 'email').ignore(1, 'uid')

  void [title, views, badTitle, slug, draft, badSlug, reqText, optText, guaranteedDraft, rawSlug, _rawSubsetCheck, modelReqEmail, formModelSlug, uniqueEmail, existsTeam, customRule]
}

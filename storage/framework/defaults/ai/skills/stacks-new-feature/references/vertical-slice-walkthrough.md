# End-to-End Stacks Feature Walkthrough (Vertical Slice Example)

## Contents
- [Step 1: Define the model (`app/Models/`)](#step-1-define-the-model-appmodels)
- [Step 2: Generate and run migrations](#step-2-generate-and-run-migrations)
- [Step 3: Create an action (`app/Actions/`)](#step-3-create-an-action-appactions)
- [Step 4: Wire routes (string-based or `createTypedRouter`)](#step-4-wire-routes-string-based-or-createtypedrouter)
- [Step 5: Optional events, mail, jobs, and dashboard views](#step-5-optional-events-mail-jobs-and-dashboard-views)
- [Step 6: Feature test, lint, and deploy](#step-6-feature-test-lint-and-deploy)

## Step 1: Define the model (`app/Models/`)

```typescript
// app/Models/Article.ts
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'Article',
  table: 'articles',
  primaryKey: 'id',
  autoIncrement: true,
  traits: {
    useTimestamps: true,
    useSearch: { searchable: ['title', 'content'], sortable: ['title', 'created_at'], filterable: ['status'] },
    useApi: { uri: 'articles', routes: ['index', 'store', 'show', 'update', 'destroy'] },
    useSeeder: { count: 10 },
    observe: true,
  },
  belongsTo: ['User'],
  attributes: {
    title: { fillable: true, required: true, validation: { rule: schema.string().max(200) }, factory: faker => faker.lorem.sentence() },
    content: { fillable: true, required: true, validation: { rule: schema.string() }, factory: faker => faker.lorem.paragraphs(3) },
    status: { fillable: true, default: 'draft', validation: { rule: schema.enum(['draft', 'published', 'archived']) }, factory: () => 'draft' },
  },
  get: {
    excerpt: attrs => `${attrs.content?.substring(0, 150)}...`,
  },
} as const)
```

## Step 2: Generate and run migrations

```bash
buddy generate:migrations      # diff models vs snapshot and emit SQL
buddy migrate                  # apply pending migrations
buddy seed                     # seed using model factories
```

## Step 3: Create an action (`app/Actions/`)

```typescript
// app/Actions/CreateArticle.ts
export default {
  name: 'CreateArticle',
  description: 'Create a new article',
  async handle(request: any) {
    const title = request.get('title')
    const content = request.get('content')
    const user = await request.user()
    const article = await Article.create({ title, content, user_id: user.id, status: 'draft' })
    return { success: true, data: article }
  },
}
```

## Step 4: Wire routes (string-based or `createTypedRouter`)

```typescript
// routes/api.ts (or rely on useApi auto-generated routes)
route.group({ prefix: '/articles', middleware: ['auth'] }, () => {
  route.get('/', 'Actions/ListArticles')
  route.post('/', 'Actions/CreateArticle')
  route.get('/{id}', 'Actions/ShowArticle')
  route.put('/{id}', 'Actions/UpdateArticle')
  route.delete('/{id}', 'Actions/DeleteArticle')
})
```

When a TypeScript client calls the API, register with `createTypedRouter()` for end-to-end compile-time inference without running `buddy generate:openapi` in between (keep string routes for non-TS consumers so they stay lazily imported; see `stacks-api`, `stacks-router`):

```typescript
import { createTypedRouter } from '@stacksjs/router'
import CreateArticle from '../app/Actions/CreateArticle'
import ListArticles from '../app/Actions/ListArticles'

export const api = createTypedRouter()
  .get('/articles', ListArticles, { middleware: 'auth' })
  .post('/articles', CreateArticle, { middleware: 'auth' })

export type AppRoutes = typeof api
// Client: const client = createTypedClient<AppRoutes>({ baseUrl })
// const created = await client.post('/articles', { title: 'x', content: 'y' })
```

## Step 5: Optional events, mail, jobs, and dashboard views

- **Dashboard:** `useApi` + `dashboard: { highlight: true }` surfaces the model automatically in the admin dashboard.
- **Events (`app/Events.ts`):**
```typescript
{
  'article:created': ['NotifySubscribers'],
  'article:published': ['SendNewsletter', 'IndexInSearchEngine'],
}
```
- **Email (`app/Mail/ArticlePublished.ts`):**
```typescript
export async function sendArticlePublished({ to, article }) {
  const { html, text } = await template('article-published', {
    variables: { title: article.title, url: `${config.app.url}/articles/${article.id}` },
  })
  await mail.sendOrFail({ to, subject: `New: ${article.title}`, html, text })
}
```
- **Background job (`app/Jobs/IndexArticle.ts`):**
```typescript
export default new Job({
  name: 'IndexArticle',
  queue: 'search',
  tries: 3,
  async handle(payload: { articleId: number }) {
    const article = await Article.find(payload.articleId)
    await search.addDocuments('articles', [article])
  },
})
```

## Step 6: Feature test, lint, and deploy

```typescript
// tests/feature/articles.test.ts
import { beforeAll, describe, expect, test } from 'bun:test'
import { refreshDatabase, setupDatabase } from '@stacksjs/testing/database'

describe('Articles', () => {
  beforeAll(async () => { await setupDatabase() })

  test('can create and list articles', async () => {
    const article = await Article.create({ title: 'Test Article', content: 'Test content', status: 'draft' })
    expect(article.title).toBe('Test Article')
    expect((await Article.all()).length).toBeGreaterThan(0)
  })
})
```

```bash
./buddy lint:fix <changed-paths>
./buddy test
./buddy deploy
```

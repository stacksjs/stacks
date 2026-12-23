# Stacks Native Idiom Cheat Sheet

Deep reference for `stacks-native`. Load when you want verified, source-checked idiomatic snippets for Data, HTTP, Auth, Background work, Messaging, Frontend, or CLI/Tests/Deploy. Snippets assume booted auto-imports (`storage/framework/auto-imports/RUNTIME.md`), so missing imports are deliberate.

## Table of Contents

- [Data: Models, Queries, Transactions, Migrations](#data-models-queries-transactions-migrations)
- [HTTP: Actions, Routes, Middleware, Validation, Errors](#http-actions-routes-middleware-validation-errors)
- [Auth, Gates, Passkeys, and API Tokens](#auth-gates-passkeys-and-api-tokens)
- [Background Work: Jobs, Scheduler, Events](#background-work-jobs-scheduler-events)
- [Messaging: Mail, Notifications, SMS, Push, Chat, Realtime](#messaging-mail-notifications-sms-push-chat-realtime)
- [Frontend: STX, Signals, Composables, ts-css](#frontend-stx-signals-composables-ts-css)
- [CLI Commands, Tests, Dev, and Deploy](#cli-commands-tests-dev-and-deploy)

## Data: Models, Queries, Transactions, Migrations

### Models (`stacks-models`, `stacks-orm`)

```ts
// app/Models/Post.ts: keep explicit imports (migrate/generate/seed load models without globals)
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'Post',
  table: 'posts',
  belongsTo: ['User'],                  // adds user_id; generated CRUD derives owner from session
  hasMany: { comments: 'Comment' },
  traits: {
    useUuid: true,
    useSoftDeletes: true,               // useTimestamps is on unless set to false
    useApi: { uri: 'posts', routes: ['index', 'store', 'show', 'update', 'destroy'] },
    useSearch: { searchable: ['title'], filterable: ['status'] },
    useSeeder: { count: 20 },
    observe: true,                      // emits post:created / post:updated / post:deleted
    taggable: true,
    commentable: true,
  },
  attributes: {
    title: { fillable: true, required: true, validation: { rule: schema.string().max(120) }, factory: f => f.lorem.words(3) },
    status: { fillable: true, default: 'draft', validation: { rule: schema.enum(['draft', 'published']) } },
    secret: { hidden: true, guarded: true, encrypted: true },
  },
  casts: { meta: 'json' },              // model-level (attributes have no `cast` key)
} as const)
```

- Extend a built-in model additively: `export default extendModel(Order, { attributes: { note: { ... } } })`.
- Gotcha: misspelled traits only warn and stay inert; observed event names lowercase the model name with no separator (`StatusReport` -> `statusreport:created`).

### Queries, transactions, pagination (`stacks-query-builder`, `stacks-database`, `stacks-pagination`)

```ts
const post = Post.find(id)                         // sync value (undefined if missing; findOrFail throws)
const rows = Post.where('status', 'published').with('user').orderBy('id', 'desc').get()
const created = await Post.create({ title })
await created.update({ title: 'New' }); await created.delete()
const page = Post.where('status', 'published').paginate(20, 2) // (perPage, page)

import { transaction } from '@stacksjs/orm'
await transaction(async tx => tx.insertInto('posts').values({ title }).execute(), { retries: 2 })
db.updateTable('posts').set({ status: 'archived' }).where('id', '=', id).execute()
```

- Gotcha: `paginate` takes `(perPage, page)`. Default `db`/model queries throw synchronously (use `try`/`catch`, never `.catch()`). `.where(...).update()`/`.delete()` return a row count.

### Migrations (`stacks-migrations`)

```sh
./buddy generate:migrations   # diff models vs snapshot; run twice to confirm no diff
./buddy migrate               # apply (--diff previews; non-interactive needs --generate)
./buddy migrate:fresh --seed  # dev only: drops everything
./buddy seed                  # skips populated tables unless --fresh
./buddy migrate:status
```

- Gotcha: always commit model + generated SQL + `storage/framework/database/model-snapshot.<dialect>.json` together.

## HTTP: Actions, Routes, Middleware, Validation, Errors

### Actions (`stacks-actions`)

```ts
// app/Actions/PublishPostAction.ts: Action, schema, response, Post are globals
export default new Action({
  name: 'Publish Post',
  method: 'POST',
  validations: { note: { rule: schema.string().max(200) } },
  async authorize(request) { return request.can('update', await Post.findOrFail(request.getParam('id'))) },
  async handle(request) {
    const post = await Post.findOrFail(request.getParam('id'))
    await post.update({ status: 'published' })
    return response.success(post)
  },
})
```

- Gotcha: attaching `model: Post` alone only supplies rules to explicit `await request.validate()`. Returning `false` from `authorize` returns 403.

### Routes, middleware, responses (`stacks-router`, `stacks-middleware`, `stacks-api`)

```ts
// routes/api.ts (auto-prefixed /api)
route.post('/posts/{id}/publish', 'Actions/PublishPostAction').middleware('auth')
route.group({ prefix: '/v1', middleware: ['auth'] }, () => {
  route.get('/me', 'Actions/Auth/GetMeAction').name('me').rateLimit(60, 'minute')
})
route.resource('tags', 'Tag', { only: ['index', 'show'] })

// Zero-generation typed client
import { createTypedClient, createTypedRouter } from '@stacksjs/router'
export const api = createTypedRouter().get('/v1/posts', PostIndexAction).post('/v1/posts', PostStoreAction, { middleware: 'auth' })
const client = createTypedClient<typeof api>({ baseUrl })
```

```ts
// app/Middleware/EnsureBeta.ts & app/Middleware.ts
export default new Middleware({ name: 'EnsureBeta', priority: 5, async handle(request) {} })
import { defineMiddleware } from '@stacksjs/router'
export default defineMiddleware({ beta: 'EnsureBeta' })
```

- Built-in aliases: `auth`, `guest`, `can:ability,model`, `throttle`, `verified`, `role`, `permission`, `abilities`, `signed`, `csrf`, `cors`, `site`, `env:production`, `maintenance`.
- Gotcha: no `route.prefix()` (use `route.group({ prefix })`) and no `response.html()` (use `response.view(html)`).

### Validation and errors (`stacks-validation`, `stacks-error-handling`)

```ts
import { validate } from '@stacksjs/validation'
const data = await validate(request, { email: schema.string().email().required() }) // drops unknown fields

import { fromPromise } from '@stacksjs/error-handling'
const r = await fromPromise(fetchThing()); if (r.isErr) await log.warn(r.error)
throw new HttpError(409, 'Already exists')
```

## Auth, Gates, Passkeys, and API Tokens

```ts
const session = await Auth.login({ email, password })
const user = await request.user()
const viewer = await Auth.user()
const token = await Auth.createToken(user, 'cli', ['posts:read'])

// app/Gates.ts
import { defineGates } from '@stacksjs/auth'
export default defineGates({ gates: { 'edit-settings': user => user.isAdmin }, policies: { Post: 'PostPolicy' } })
await request.authorize('update', post) // throws 403
```

- 2FA: `generateTwoFactorSetup`, `enableTwoFactor`, `verifyTwoFactorLoginCode`. Passkeys: `beginPasskeyRegistration`, `finishPasskeyAuthentication` (browser: `@stacksjs/auth/passkeys-browser`).
- Machine/API keys are scoped personal access tokens (`createToken(id, name, ['posts:read'], { expiresAt, withRefreshToken: false })` with `tokenableType` for non-user owners). Never hand-roll secret columns.

## Background Work: Jobs, Scheduler, Events

```ts
// app/Jobs/SendWelcomeEmail.ts (import Job - global Job is the model!)
import { Job } from '@stacksjs/queue'
export default new Job({ name: 'SendWelcomeEmail', queue: 'emails', tries: 3, backoff: [10, 30, 60], async handle({ email }: { email: string }) {} })

await SendWelcomeEmail.dispatch({ email })
import { job } from '@stacksjs/queue'
await job('SendWelcomeEmail', { email }).delay(60).afterCommit().dispatch() // waits for tx commit
```

```ts
// app/Scheduler.ts (keep chains synchronous; microtask auto-starts)
export default function () {
  schedule.job('Inspire').hourly().onQueue('default')
  schedule.action('CleanupTempFiles').everyFiveMinutes().withoutOverlapping()
  schedule.command('echo hi').dailyAt('02:00').onOneServer()
}
```

```ts
// app/Events.ts & app/Listeners/NotifyOps.ts
import { defineEvents, defineListener, dispatchAndCollect } from '@stacksjs/events'
export default defineEvents({ 'user:registered': ['SendWelcomeEmail'] })
export default defineListener({ listensTo: 'invoice:settled', handle: async (payload) => {} })
dispatch('invoice:settled', { id }) // global; `emit` is realtime, NOT events
const results = await dispatchAndCollect('invoice:settled', { id })
```

## Messaging: Mail, Notifications, SMS, Push, Chat, Realtime

```ts
const { html, text } = await template('welcome', { variables: { name }, subject: 'Hi' })
await mail.sendOrFail({ to: [email], subject: 'Hi', html, text })
const results = await notify({ userId, email, phone }, { subject: 'Shipped', body }, ['email', 'sms', 'database'])

import { sms } from '@stacksjs/sms'; await sms().to('+15551234567').body('Code 1234').send()
import { send as push } from '@stacksjs/push'; await push(token, { title, body }, { driver: 'fcm' })
import { send as chat } from '@stacksjs/chat'; await chat({ content: 'Deployed' }, { driver: 'slack' })
emit('orders', 'created', { id }) // emitToUser(42, 'notice', data) -> private-user.42
```

- Gotcha: `notify()` resolves even when a channel fails (inspect `result.success`); only `notify()` enforces SMS STOP opt-outs.

## Frontend: STX, Signals, Composables, ts-css

```stx
@extends('layouts/default')
<script server>
const post = Post.where('slug', String(params?.slug || '')).first()
if (!post) notFound()
</script>
<script client>
const likes = state(0)
const label = derived(() => `${likes()} likes`)
const { data: comments } = useFetch('/api/comments')
</script>
@section('content')
  <h1 class="text-2xl font-semibold dark:text-white">{{ post.title }}</h1>
  @foreach (post.tags as tag) <span>{{ tag }}</span> @endforeach
  <button @click="likes.update(n => n + 1)"><i class="i-hugeicons-favourite"></i> {{ label() }}</button>
  <Card :title="post.title" />
@endsection
```

- Signals are callable (`count()`, `.set()`, `.update()`, never `.value`). No `var`/`document`/`window`. `@foreach` takes no `$` sigil. Class names must be static complete strings. Bare stx `useForm(schema, initial)` differs from imported `@stacksjs/composables` `useForm({ ... })`.

## CLI Commands, Tests, Dev, and Deploy

```ts
// app/Commands/Greet.ts (auto-discovered; options come first)
import { defineCommand } from '@stacksjs/cli'
export default defineCommand({
  name: 'greet <who>', description: 'Greet a user',
  options: { '--loud, -l': { description: 'Shout', default: false } },
  handle(options, who) { console.log(options.loud ? who.toUpperCase() : who) },
})
```

```ts
// tests/feature/posts.test.ts (stacks-testing)
import { actingAs, describe, expect, test } from '@stacksjs/testing'
import { assertDatabaseHas, factory, refreshDatabase } from '@stacksjs/testing/database'
test('creates a post', async () => {
  await refreshDatabase()
  const user = await factory('User').create()
  await actingAs(user).post('/api/posts', { title: 'Hi' })
  await assertDatabaseHas('posts', { title: 'Hi' })
})
```

```sh
./buddy dev                   # frontend :3000, api :3008, admin :3002, docs :3006
./buddy test                  # --feature / --unit / path
./buddy build                 # without a TTY builds frontend views
./buddy deploy --dry-run      # preview first; CI needs --yes; rollback: buddy deploy:rollback
./buddy tinker                # REPL with booted app
```

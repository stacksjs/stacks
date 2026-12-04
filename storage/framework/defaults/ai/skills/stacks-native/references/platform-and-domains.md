# Native Platform Services, Domains, and Utilities Cheat Sheet

Disclosed reference for `stacks-native`. Return to [SKILL.md](../SKILL.md) for the core workflow and rules.

## Contents

- Platform services
- Domains
- Utilities (`stacks-strings`, `stacks-arrays`, `stacks-collections`, `stacks-datetime`, `stacks-slug`)

## Platform services

```ts
// Cache (stacks-cache): not a global. TTL in seconds, 0 = forever, omitted = config.cache.ttl
import { cache } from '@stacksjs/cache'
await cache.remember(`post:${id}`, 300, () => Post.find(id)); await cache.del(`post:${id}`)

// Storage (stacks-storage)
import { Storage } from '@stacksjs/storage'   // the global `storage` is a lower-level namespace, not this facade
const saved = await Storage.put(file, { disk: 'public', dir: 'avatars' })   // { path, url, ... }
await Storage.disk('s3').write('x.txt', bytes)   // disk() returns an adapter: write/read/deleteFile/publicUrl

// Search (stacks-search-engine), from the useSearch trait
const hits = await Post.search('widget').where({ status: 'published' }).paginate(20, 1)

// Logging, env, config (stacks-logging, stacks-env, stacks-config)
await log.info('Order created', { orderId }); await log.error('Charge failed', err, { orderId })
import { env } from '@stacksjs/env'
const debug = env.DEBUG; const name = config.app.name   // config and log are globals; declare env keys in config/env.ts

// i18n (stacks-i18n): t is a global; strings live in locales/*.yml with {name} interpolation
t('greeting', { name })

// Feature flags vs bundles (stacks-feature-flags, stacks-features)
if (await Feature.for(user.id).active('new-checkout')) { /* user-scoped rollout, async */ }
import { feature } from '@stacksjs/config'; if (feature('commerce')) { /* framework bundle, sync */ }
```

**Gotcha:** `cache` has no `forget()`; use `del`. `Storage.disk()` has no
`put`/`get`. The search index holds only `id` plus the listed fields. Read
`config` after `await overridesReady` in boot-time code. `setLocale` is
process-global; use `applyRequestLocale(req)` per request.

## Domains

```ts
// CMS (stacks-cms): built-in Post, Author, Page, Menu, Redirect, Comment, Tag models
import { authors, posts } from '@stacksjs/cms'
const published = await posts.fetchByStatus('published'); await posts.fetchByAuthor(authorId)
// override a CMS endpoint: create app/Actions/Cms/PostIndexAction.ts

// Payments and commerce (stacks-payments, stacks-commerce): integer cents
import { Payment } from '@stacksjs/payments'
const session = await Payment.checkout(user, { mode: 'payment', lines: [{ price: 'price_x', quantity: 1 }], successUrl, cancelUrl })
await Payment.subscribe(user, 'premium-monthly')
import { commerce } from '@stacksjs/commerce'; await commerce.orders.placeOrder({ order, items, payment, idempotencyKey })

// AI (stacks-ai): provider comes from config ai.default, a provider name or model id
import { createAIClient, createEmbedding } from '@stacksjs/ai'
const { content } = await createAIClient(config.ai).generate([{ role: 'user', content: 'Hi' }], { system: 'Be brief.' })
```

- **Sites:** `@stacksjs/sites` provides `siteResolver`, `currentSite()` and
  `forSite(query, column, siteId)`. Queries are not scoped to a site automatically.
- **Newsletter:** `newsletter.subscribe(email, { list })` from `@stacksjs/newsletter`.
- **Analytics:** render `getAnalyticsHead(analytics)` in your layout, or set
  `injectHead: true` in `config/analytics.ts` and the stx servers add the tag
  to every page's head (not the dashboard, and not twice).
- **Images:** `image(src).widths([320, 640]).formats(['avif', 'webp']).generate()`.
- **Charts:** `new Chart(canvas, { type, data })` from `@stacksjs/charts`.
- **Gotcha:** the default `User` is not `billable`. Publish it and enable the
  trait before calling `user.checkout()`. `ask()`/`summarize()` always use
  Bedrock, and `createEmbedding` defaults to OpenAI.

## Utilities (`stacks-strings`, `stacks-arrays`, `stacks-collections`, `stacks-datetime`, `stacks-slug`)

```ts
import { camelCase, plural, slug, truncate } from '@stacksjs/strings'   // slug('Hello World') -> 'hello-world'
import { chunk, groupBy, sortBy, unique } from '@stacksjs/arrays'
collect(users).pluck('name').toArray()                                  // collect is a server global
import { now } from '@stacksjs/datetime'; now().addDays(3).format('YYYY-MM-DD')   // immutable, months 1-based
import { uniqueSlug } from '@stacksjs/slug'; await uniqueSlug(title, { table: 'posts', column: 'slug' })
```

**Gotcha:** `uniqueSlug` checks first and writes later, so keep a UNIQUE
index. `arrays.range()` is a statistic (max minus min), not a sequence.

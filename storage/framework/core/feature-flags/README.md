# @stacksjs/feature-flags

Typed, scoped feature flags for Stacks applications. The API follows the useful parts of Laravel Pennant while keeping storage and scope handling explicit for TypeScript.

```ts
import { Feature, percentage, variants } from '@stacksjs/feature-flags'

Feature.define('new-checkout', percentage(10))
Feature.define('search-layout', variants({ control: 50, compact: 30, visual: 20 }))
Feature.define('team-reports', team => team.plan === 'pro')

if (await Feature.for(user).active('new-checkout')) {
  // Render the new checkout.
}

const layout = await Feature.value('search-layout', user)
```

Scopes are type-aware. Stacks ORM instances use their model definition and ID automatically. Plain objects with an `id` should provide `featureFlagType` when IDs can overlap across domain types:

```ts
await Feature.for({ id: account.id, featureFlagType: 'Account' }).active('team-reports')
```

Resolved values are sticky per scope. The first evaluation is stored by the configured driver and reused until it is changed or forgotten. When two processes resolve the same scope at once, the value stored first is the one both keep, through the driver's optional `add()`; a custom driver without it lets the later write win.

```ts
await Feature.for(user).activate('new-checkout')
await Feature.for(user).deactivate('new-checkout')
await Feature.for(user).forget('new-checkout') // evaluate its definition again
await Feature.purge('new-checkout') // forget it for every scope
```

## Flags in `app/Features`

The global `Feature` facade discovers `app/Features` before its first read. A file exports a class or object with `resolve(scope)`, and may give a `description` and `rollout: false` (a flag decided scope by scope only, which `rollout()` refuses). `await Feature.flags()` lists them.

## Decisions, expiry and rollouts

`activate` and `deactivate` store a decision for one scope. A decision outranks everything but `forceOn`/`forceOff`, and it can lapse on a date, after which the scope gets its rollout or definition again:

```ts
await Feature.for(team).activate('beta-ranking', true, { expiresAt: '2027-03-01' })
await Feature.for(team).assignment('beta-ranking') // { scopeKey, value, expiresAt } or null
await Feature.assignments('beta-ranking') // every scope with a decision in force
```

A rollout turns a flag on for a share of scopes at run time, without a deploy. Scopes are picked by the same stable bucket `percentage()` uses, so raising the share keeps everyone already in, and moving a rollout into code later keeps the same cohort. Nothing is stored per scope, so lowering or clearing it takes scopes out again:

```ts
await Feature.rollout('new-tiles', 25, { expiresAt: new Date('2027-01-31') })
await Feature.rolloutOf('new-tiles') // { percentage, value, expiresAt } or null
await Feature.clearRollout('new-tiles')
```

For each scope the order is: a global `forceOn`/`forceOff`, then a decision for the scope, then the rollout, then a value the definition resolved earlier, then the definition. `purge` forgets the rollout along with every scope's value. Rows stored before decisions were tracked read as resolved values.

Decisions are stored as `{ "$feature": { value, expiresAt } }`, which is how the manager tells them from resolved values, so a flag value cannot be an object whose only key is `$feature`. Listing decisions needs a driver with `scopes(name)`; the memory and database drivers have it.

## Configuration

`config/feature-flags.ts` selects the global facade's driver:

```ts
import { defineFeatureFlags } from '@stacksjs/config'

export default defineFeatureFlags({
  default: 'database',
  missing: 'false',
  drivers: {
    memory: { cloneValues: true },
    database: { table: 'feature_flags', autoCreate: false },
  },
})
```

The schema belongs to this package. It never writes into an application's `database/migrations` directory. `buddy migrate` creates the default `feature_flags` table with the framework's other tables; an app that renames it can provision it explicitly, opt into lazy creation, or publish the generated SQL through its own migration workflow:

```ts
import { db } from '@stacksjs/database'
import { ensureFeatureFlagTable, featureFlagMigrationSql } from '@stacksjs/feature-flags'

await ensureFeatureFlagTable(db, { dialect: 'sqlite', table: 'feature_flags' })
const statements = featureFlagMigrationSql({ dialect: 'postgres' })
```

Set `autoCreate: true` only when runtime DDL is appropriate for the application. Production applications will usually leave it disabled and let `buddy migrate` create the table.

Use an isolated manager in tests:

```ts
import { createFeatureFlags } from '@stacksjs/feature-flags'

const flags = createFeatureFlags()
flags.define({ checkout: true, recommendations: false })
```

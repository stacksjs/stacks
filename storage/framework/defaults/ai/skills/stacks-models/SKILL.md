---
name: stacks-models
description: Use for models - defineModel, extendModel, attributes, relations, traits, ownership, the 119 built-in framework models. Covers app/Models/.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript, SQLite >= 3.47.2
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Models

Everything about a table (schema, validation, factory, relationships, traits, ownership) is declared in one `defineModel()` call under `app/Models/`. Migrations are generated from models; there is no separate model build step.

## Disclosed References

Load only when your task touches that area:

- [Model Capabilities and `extendModel`](references/model-capabilities.md) - additive `extendModel` merge rules, casts, encryption, ownership resolvers, validation, lifecycle hooks, search, pagination, sharding, and type utilities.
- [Access Control, Dashboard Config, Sensitive Fields, and GDPR](references/access-and-gdpr.md) - `useApi` middleware/roles/policies, `dashboard` model UI options, `encrypted`/`sensitive` columns, and GDPR personal data / bounded retention jobs.
- [Model Seeding and Built-in Model Categories](references/seeding-and-builtin-catalog.md) - seeding workflow, factories, and categorized overview of built-in framework models.

## Key Paths

- App models & overrides: `app/Models/` (`buddy publish:model User` copies a default as a starting point; prefer `extendModel` for additive changes)
- Built-in models: `storage/framework/defaults/app/Models/` (holds 119, and that catalog is grouped in `references/seeding-and-builtin-catalog.md`)
- Contract source: `storage/framework/core/orm/src/define-model.ts`

## Writing a Model

```ts
// app/Models/Product.ts (model files keep explicit imports; migrate/generate skip preloader globals)
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'Product',
  table: 'products',
  primaryKey: 'id',
  autoIncrement: true,

  traits: {
    useUuid: true,
    useTimestamps: true,
    useApi: { uri: 'products', routes: ['index', 'store', 'show', 'update', 'destroy'] },
    useSearch: { searchable: ['name'], filterable: ['status'] },
    observe: true,
  },

  belongsTo: [{ model: 'Category', onDelete: 'restrict' }],
  hasMany: ['Review'],
  indexes: [{ name: 'products_status_idx', columns: ['status'] }],

  attributes: {
    name: {
      required: true,
      fillable: true,
      order: 1,
      validation: { rule: schema.string().min(3).max(100) },
      factory: faker => faker.commerce.productName(),
    },
    priceCents: {
      required: true,
      fillable: true,
      validation: { rule: schema.number().integer().min(0) },
      factory: faker => faker.number.int({ min: 100, max: 10000 }),
    },
    status: {
      required: true,
      fillable: true,
      default: 'draft',
      validation: { rule: schema.enum(['draft', 'published', 'archived']) },
      factory: faker => faker.helpers.arrayElement(['draft', 'published', 'archived']),
    },
  },
} as const)
```

Keep `as const` so inferred `ModelRow<typeof Product>` stays exact.

## Attribute Fields and Traits

- **Attribute fields:** `required` (`NOT NULL`), `nullable`, `default`, `unique`, `type` (overrides validator inference), `precision`/`scale` (`decimal(p, s)`), `order`, `fillable`, `guarded`, `hidden` (omitted from JSON), `foreignKey`, `personal` (GDPR), `factory: (faker, attrs) => val`, `validation: { rule, message? }` (enforced on direct ORM writes too), `encrypted`, `sensitive`.
- **Traits:** `useUuid`, `useTimestamps` (on by default), `useSoftDeletes`, `useAuth` (`{ usePasskey: true }`, also adds `morphMany` `PersonalAccessToken`), `useApi`, `useSearch`, `useSocials`, `useActivityLog`, `useAudit` (hash-chained `model_audits`), `observe`, `billable`, `taggable`, `categorizable`, `commentable`, `likeable`, `useSeeder`, `gdpr`.

## Relationships, Accessors, and Scopes

- Supported: `hasOne`, `hasMany`, `belongsTo`, `belongsToMany`, `hasOneThrough`, `hasManyThrough`, `morphOne`, `morphMany`, `morphTo`, `morphToMany`, `morphedByMany`.
- Declare `onDelete: 'cascade' | 'set null' | 'restrict' | 'no action'` on `belongsTo` objects rather than cascading manually in app code (not for polymorphic `*_id`/`*_type` pairs).
- For many-to-many relations owning a custom pivot schema, use the named object form (`belongsToMany: { tags: { model, table, foreignKey, relatedKey, pivot: { columns, timestamps, uniques } } }`), then call `post.tags().sync(ids)` / `.detach()`.
- Accessors & scopes: `get: { fullName: m => ... }`, `set: { password: a => makeHashSync(a.password) }` (keep `set` hooks synchronous so model writes remain synchronous), `scopes: { published: q => q.where('status', 'published') }`.

## Workflow and CLI

```sh
buddy make:model Product        # scaffold app/Models/Product.ts
buddy publish:model User        # copy a built-in model to app/Models/
buddy generate:migrations       # diff models against snapshot, emit SQL
buddy migrate                   # apply pending migrations
buddy migrate:fresh --seed      # dev only: drop, re-migrate, seed
```

## Gotchas

- **Row scoping fails closed (`security.api.rowScoping: 'deny'`):** if a `useApi` model's `store`/`update`/`destroy` route returns 404, declare an owner (`belongsTo: ['User'|'Team']`, an `ownership` resolver from `@stacksjs/orm`, or explicit `ownership: false`).
- **Store money in integer minor units (cents):** never store prices or balances as floats.
- **Fractional numbers default to `decimal(10,2)`:** `type: 'number'` wins over `schema.float()` and silently rounds `0.6234` to `0.62`. Declare explicit `precision` and `scale`, or `type: 'double'`.
- **Singular trait names:** write `commentable` (not `commentables`).
- **`hidden` vs `guarded`:** `hidden` strips a field from JSON output; `guarded` blocks mass assignment. Sensitive secrets need both `hidden: true` and no `fillable: true`.
- **Keep `set:` hooks synchronous** (e.g. `makeHashSync`) so model writes stay synchronous rather than flipping to promises.
- **Model files keep explicit imports:** `buddy generate:migrations`, `migrate`, and `seed` load models without the server preloader's globals.
- For programmatic model metadata introspection shared by ORM and migrations, see `stacks-model-meta`.

---
name: stacks-models
description: Use for defining/extending models - defineModel, extendModel, attributes, relationships, traits, ownership, and the 119 built-in framework models. Covers app/Models/.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript, SQLite >= 3.47.2
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Models

## Key Paths
- Your models: `app/Models/` (create it; it does not exist in a fresh project)
- Built-in models: `storage/framework/defaults/app/Models/` (grouped
  into `commerce/`, `Content/`, `realtime/` and a flat top level)
- Actual `defineModel` contract: `storage/framework/core/orm/src/define-model.ts`
- Compatibility `ModelOptions` / `Attribute` types: `storage/framework/core/types/src/model.ts`
- Attribute presets: `storage/framework/types/attributes.ts`

To customize a built-in model, create the same filename under `app/Models/` -
`app/Models/User.ts` wins over the default. `buddy publish:model User` copies the
default across as a starting point.

For an additive override, use `extendModel` rather than copying the full built-in
definition. Read [references/model-capabilities.md](references/model-capabilities.md)
for merge rules, casts, encryption, ownership, validation, lifecycle, search,
pagination, sharding, and the native type utilities.

## Writing a model

Everything - schema, validation, factory, relationships, behavior - is declared
in one `defineModel()` call. Migrations are derived from this; you do not write
the SQL.

```ts
// app/Models/Product.ts
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation'

export default defineModel({
  name: 'Product',        // declare the model identity explicitly
  table: 'products',      // declare the database table explicitly
  primaryKey: 'id',       // default
  autoIncrement: true,    // default

  traits: {
    useUuid: true,
    useTimestamps: true,
    useApi: { uri: 'products', routes: ['index', 'store', 'show', 'update', 'destroy'] },
    useSearch: { searchable: ['name'], filterable: ['status'] },
    observe: true,
  },

  belongsTo: ['Category'],
  hasMany: ['Review'],

  attributes: {
    name: {
      required: true,
      fillable: true,
      order: 1,
      validation: {
        rule: schema.string().min(3).max(100),
        message: { max: 'Name must have a maximum of 100 characters' },
      },
      factory: faker => faker.commerce.productName(),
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

`as const` is what the built-in models use - it narrows literal types so the
generated model types stay precise.

### Attribute fields

The modern `defineModel` contract accepts attributes inferred from an explicit
type, validation rule, factory, or default. A validator is recommended for
request-facing values, but is not mandatory for every internal attribute.
An unclassified value can infer `unknown`; declare the intended type instead
of forcing a cast. See `orm/tests/inference-attributes.test-d.ts`.

| Field | Effect |
|---|---|
| `required` | Value required; emits a `NOT NULL` column |
| `nullable` | Explicit nullability override |
| `default` | Column default (`string \| number \| boolean \| Date`) |
| `unique` | Unique constraint |
| `type` | Force the column type instead of inferring from the rule. `'number'` is a decimal and wins over the rule (see Gotchas) |
| `precision` / `scale` | Digits of a decimal column, `decimal(precision, scale)`. Declaring either makes the column a decimal; unset is `decimal(10,2)` |
| `order` | Column order in the table and in dashboard forms |
| `fillable` | Allow mass assignment |
| `guarded` | Block mass assignment |
| `hidden` | Exclude from JSON serialization (passwords, tokens) |
| `foreignKey` | Disable, infer, or configure the FK constraint |
| `personal` | Personal data: exported by `gdpr:export`, anonymized by erasure and retention. `true`, or `{ anonymize?, export? }`. See "Personal data (GDPR)" below |
| `factory` | `(faker, attributes) => value`, used by seeders and tests. `attributes` holds what this record's earlier-declared factories produced, so one value can depend on another: `(faker, { discountType }) => ...` |
| `validation` | `{ rule, message? }` - declared rules are enforced on direct ORM writes and generated CRUD |
| `encrypted` | Encrypt persisted values and decrypt model reads; raw queries still see stored ciphertext |
| `sensitive` | Encrypt text, hide default API output, classify as personal, redact logs and exclude from search. Audits model reads under HIPAA |

`encrypted` applies to the model's own writes and reads only. A write through the
query builder (`db.insertInto(table).values(row)`) is not encrypted on its own: wrap
the row with `encryptRow(table, row)`, and decrypt query-builder reads with
`decryptRow(table, row)` / `decryptRows(table, rows)`, all from `@stacksjs/orm`.
They take column or attribute names, are idempotent, and throw for a table no loaded
model defines; `encryptedColumns(table)` lists a table's encrypted columns.

Use `sensitive: true` for regulated text. The preset stores encrypted text
and registers the attribute name for log redaction. It marks the field
`personal`, preserving explicit GDPR options such as `export: false`.
Generated and dashboard model reads are audited under `hipaa`, and
`buddy compliance:check` lists the effective controls per field. A generated
index or show response includes a sensitive field only when an authenticated
caller selects it with `?fields=` and the model names it in
`traits.useApi.sensitiveFields`. The route's authorization still applies.
For custom actions, `makeVisible()` is an explicit server-side selection
after authorization.

### Traits

| Trait | What it adds |
|---|---|
| `useUuid` | UUID column alongside the primary key |
| `useTimestamps` (alias `timestampable`) | `created_at` / `updated_at`. On by default |
| `useSoftDeletes` (alias `softDeletable`) | `deleted_at` plus soft-delete query scopes |
| `useAuth` (alias `authenticatable`) | Auth columns; `{ usePasskey: true }` adds passkeys. Also confers `morphMany: { tokenable: 'PersonalAccessToken' }`, so any authenticatable model can hold API tokens |
| `useApi` | Generates REST actions and routes: `{ uri, routes, middleware? }` |
| `useSearch` (alias `searchable`) | Search-engine indexing: `{ displayable, searchable, sortable, filterable }` |
| `useSocials` | OAuth identities, e.g. `['github']` |
| `useActivityLog` | Writes an `activities` feed row per change: `{ logOnly }` / `{ include }` / `{ exclude }` pick the attributes |
| `useAudit` | Writes a `model_audits` row per change with an old/new diff, as the next link of a hash chain (`buddy audit-log:verify`) |
| `observe` | Emits `{model}:created` / `:updated` / `:deleted` events |
| `billable` | Stripe methods (`checkout()`, `activeSubscription()`, ...) |
| `taggable` / `categorizable` / `commentable` / `likeable` | Pivot tables and their relation methods |
| `gdpr` | Whose data the rows are (`subject`), what erasure does (`erasure`), how long rows live (`retention`), and why (`basis`, `purpose`). See "Personal data (GDPR)" below |

Also at the top level: `indexes: [{ name, columns, unique?, where? }]` for
composite and partial-unique indexes, and `dashboard: { highlight: true }` to
feature the model in the admin UI. Use `dashboard: { access: false }` to
exclude a model from generic dashboard catalogs/counts/search and the generic
model-browser CRUD Actions before database work. Its default is `true`;
`dashboard.enabled: false` still only hides the sidebar row. `access` leaves
direct ORM calls, named domain Actions and generated `useApi` routes available.
Those APIs require their own route selection, middleware, ownership and policies.

`dashboard: { columns: ['name', 'email', 'team', 'createdAt'] }` names the
columns the model's dashboard list shows, in order, by attribute, column or
`belongsTo`. Left out, the list shows every column. See `stacks-dashboard`.

`dashboard: { writes: ['update', 'destroy'] }` names what an operator may do to
the model's rows from the dashboard (`store`, `update`, `destroy`). Left out,
the dashboard offers the writes the `useApi` routes declare. Name it when the
two should differ: `User` is editable and deletable in the dashboard while its
API offers neither, and `store` for it means an emailed invitation, since no
form can supply a password. It opens nothing on the generated API. See
`stacks-dashboard`.

`dashboard: { fields: { amount: { label: 'Total', format: 'money' } } }` says
how one field is called, shown and asked for where the attribute cannot: a
`label`, a `format` (`money`, `number`, `percent`, `bytes`, `duration`, `date`,
`datetime`, `badge`, `link`, `image`, `code`, `text`), `help` under its input,
and for a field of text the `input` it gets (`text`, `longtext`, `email`,
`url`, `markdown` for an editor with a preview, `upload` for a file chooser
that stores the file and keeps its address, with `accept` for the kinds it
takes). It changes how a field reads, never what may be read or written. See
`stacks-dashboard`.

`dashboard: { actions: [{ name: 'ship', action: 'Actions/Orders/ShipOrderAction' }] }`
names what an operator can do to a record beyond editing it: each entry is a
button that runs an action of the app's on that record, with an optional
`label`, `icon`, `confirm` sentence, `destructive` flag, `on` (`record`,
`row`, `bulk` for a selection) and `when` (the field values a record must
hold, or `{ not: ... }` the ones it must not). An action that takes input is asked for it in a form built from its
own `validations`; `fields` refines how each is asked. The model names the
behaviour and the action does it. See `stacks-dashboard`.

`useApi` is an API capability, not a dashboard-view generator. Its generated
routes are registered from the merged model registry. Framework defaults are
loaded first, then recursive `app/Models/` definitions override matching model
names. Protect non-public resources at the model:

```ts
useApi: {
  uri: 'mail-preferences',
  routes: ['index', 'store', 'show', 'update', 'destroy'],
  middleware: ['auth'],
}
```

`security.api.models` and `STACKS_MODEL_APIS` select which `useApi` definitions
publish routes. The environment setting wins; `all`, `own`, `none`, or named
models can narrow the surface. An app override counts as its own model.
Selection does not add the trait or replace middleware/ownership checks, and
it is separate from feature bundle and database migration selection. See
`orm/tests/model-api-selection.test.ts` before configuring a restricted API.

Dashboard-specific endpoints may still use scoped Actions when their transport
shape, authorization boundary, or aggregation differs from generic CRUD. Do
not expose a sensitive model through unguarded generated routes just because a
separate dashboard endpoint is protected.

#### Who may reach the generated routes

Omit `middleware` and reads AND writes get `auth`: an undeclared read route is
how a customer list leaks (#2224). Four declaration forms, narrowest last:

```ts
middleware: ['auth']                       // every ability
middleware: []                             // every ability public; warns at boot
middleware: { read: [], write: ['auth'] }  // public catalog, guarded writes
middleware: { write: ['auth'], destroy: ['auth', 'role:admin'] }  // per ability
```

`read` covers `index` and `show`; `write` covers `store`, `update` and
`destroy`; an ability name overrides its side; and `destroy` covers bulk-delete
with the single delete. Use the per-ability form for the "fewer actions" half of
a tiered role - "may file an order, may not void one" is `store` versus
`destroy`, which the read/write split cannot express. Declaring one ability
leaves the other four on `auth`, so narrowing one route never widens another.

A model is also gated by the roles it declares for the dashboard:

```ts
dashboard: { roles: ['admin'] }   // hides the sidebar row AND gates every generated route
```

That one declaration covers both surfaces (#2883). It appends `role:admin` to
the resolved middleware of each ability, unless that ability names a `role:`
itself (explicit wins) or was explicitly emptied (a deliberately public surface
is reported at boot, not quietly closed). `dashboard: { roles: [...], enforce:
false }` keeps the row hidden and the API as the middleware leaves it, for a row
hidden only to reduce clutter.

Row-level scoping is separate and already on: a model scopes rows by an
`ownership` config or a `team_id` column, and `security.api.rowScoping` defaults
to `'deny'`, which withholds store/update/destroy from a model that scopes
neither (#2375). A role says who may call the route; ownership says which rows
are theirs. A tiered app usually needs both.

#### Per-row rules: a policy

Middleware answers "may this caller use this endpoint". A policy answers "may
this caller do this to THIS row", which is the part a role cannot express. The
generated routes consult one when the model has one (#2883):

| Route | Ability | Subject |
|---|---|---|
| `index` | `viewAny` | none |
| `show` | `view` | the row |
| `store` | `create` | none |
| `update` | `update` | the existing row |
| `destroy`, bulk-delete | `delete` | the row, one call each |

```ts
// app/Policies/OrderPolicy.ts
export default class OrderPolicy {
  viewAny(user) { return user !== null }
  view(user, order) { return order.customer_id === user?.id }
  delete(user, order) { return order.status === 'draft' && order.customer_id === user?.id }
}
```

Register it in `app/Gates.ts` under `policies`, or name it `<Model>Policy` under
`app/Policies/` and it is discovered by convention. A model with no policy is
unaffected, so adding one is opt-in per model. A refusal is a 403 carrying the
policy's own message; an ability the policy does not implement is a refusal too,
so a partial policy does not leave the rest open.

`Gate.inspectFor(model, ability, user, row)` is the same check from your own
code, keyed by model NAME rather than by instance - which is what a dashboard
action holding a query-builder row needs. It answers null for "no policy
registered", which is deliberately distinct from a denial; `Gate.allowsFor`
is the boolean form that reads null as allowed.

Generated store and update routes accept both spellings of every fillable
attribute and each foreign key implied by `belongsTo`. Declaring Product as a
belongs-to relation therefore accepts `productId` or `product_id` without
duplicating that relationship column as an attribute.

### Relationships

`hasOne`, `hasMany`, `belongsTo`, `belongsToMany`, `hasOneThrough`,
`hasManyThrough`, `morphOne`, `morphMany`, `morphTo`, `morphToMany`,
`morphedByMany`. Each takes an array of model names, or an object form when you
need to name the foreign key.

The object form is also where a `belongsTo` says what happens to its row when
the row it points at is deleted:

```ts
belongsTo: [
  { model: 'Repository', onDelete: 'cascade' },
  { model: 'User', foreignKey: 'author_id', onDelete: 'set null' },
],
```

`'cascade' | 'set null' | 'restrict' | 'no action'`, enforced by the database
on the foreign key. Left off, the default applies: the delete is refused while
a child still points at the row.

Worth declaring rather than deleting children in application code. The order
has to be right in every place that deletes, forever, and the place that misses
one leaves rows nothing can reach - while the database applies the rule to
deletes the application never made: a manual `DELETE`, a restore, another
service sharing the schema. Not for a polymorphic pair (`commentable_id`
beside `commentable_type`): those carry no foreign key at all, because a
constraint would name one table and reject every row pointing at another.

Use the named object form for a many-to-many relation that owns its pivot
schema. It keeps the relation accessor, migration, pivot defaults, timestamps,
and uniqueness in the model definition:

```ts
belongsToMany: {
  tags: {
    model: 'Tag',
    table: 'taggable_models',
    foreignKey: 'taggable_id',
    relatedKey: 'tag_id',
    pivot: {
      columns: {
        taggable_type: { default: 'posts' },
      },
      timestamps: true,
      uniques: [['tag_id', 'taggable_id', 'taggable_type']],
    },
  },
},
```

An instance then exposes the named relation directly:

```ts
const post = await Post.find(id)
await post.tags().sync(tagIds)
await post.tags().detach()
```

The legacy array form remains supported. Prefer the named form when the pivot
has custom keys, columns, defaults, timestamps, or uniqueness. Run
`buddy generate:migrations` after changing pivot metadata.

### Computed properties and scopes

```ts
get: {
  fullName: (model) => `${model.firstName} ${model.lastName}`,
},
set: {
  password: (attributes) => makeHash(attributes.password),
},
scopes: {
  published: (query) => query.where('status', 'published'),
},
```

## Personal data (GDPR)

Declared on the model, read by access exports, erasure, retention and the
processing register (stacksjs/stacks#365). Full guide: `docs/guide/gdpr.md`.

```ts
belongsTo: ['Customer'],
traits: {
  gdpr: {
    subject: { via: 'Customer' },   // or 'user_id', ['a_id', 'b_id'], { column, where }, { email: 'col' }
    erasure: 'anonymize',           // default; or 'delete' | 'keep'
    retention: { days: 3650, action: 'anonymize' }, // optional; column defaults to created_at
    basis: 'legal_obligation',
    purpose: 'Order fulfilment, kept for tax and accounting',
  },
},
attributes: {
  deliveryAddress: { personal: true, validation: { rule: schema.string() } },
},
```

- `subject` is derived when left out: `id` on `User`, the `belongsTo: ['User']`
  foreign key elsewhere. A `via` parent must itself declare a subject.
- Anonymization writes NULL to nullable columns and a typed placeholder to
  `NOT NULL` ones (`erased-<id>` when unique). A column is `NOT NULL` when its
  validation rule is `.required()`, which is what the migrations read, or
  when it sets `required: true`; `nullable: true` overrides both. A `NOT NULL`
  enum or timestamp needs `personal: { anonymize: <value> }`, or every
  request refuses to run.
- A model that `belongsTo: ['User']` and declares nothing is **unclassified**:
  erasure does not reach it and `buddy gdpr:register` lists it. Classify it, even
  as `erasure: 'keep'`. `core/orm/tests/gdpr.test.ts` fails if a built-in one is.
- Engine: `exportSubjectData`, `eraseSubject({ dryRun })`, `pruneRetainedData`,
  `resolveGdprPlan`, `renderProcessingRegister`, and `anonymizedRows(model,
  rows)` (which rows already hold what erasure writes, for labelling an erased
  account in a list), all from `@stacksjs/orm`. The dashboard's delete runs
  `eraseSubject` for a user the database will not delete: see `stacks-dashboard`.
  Commands: `buddy gdpr:export|erase|prune|register|register:check`. Every
  request writes a `gdpr_requests` row (the `GdprRequest` model).

## Workflow

```sh
buddy make:model Product        # scaffold app/Models/Product.ts
buddy generate:migrations       # diff models against the schema, emit SQL
# review the generated file in database/migrations/
buddy migrate                   # apply it
buddy migrate:fresh --seed      # dev only: drop, re-migrate, seed
```

Models resolve at runtime through `createModel()` from `bun-query-builder` -
there is no build step between editing a model and querying it. Only migrations
need generating.

## CLI Commands
- `buddy make:model [name]` - scaffold a model in `app/Models/`
- `buddy publish:model [name]` - copy a built-in model into `app/Models/` to override it
- `buddy generate:migrations` - diff models against the schema and emit SQL
- `buddy migrate` / `buddy migrate:fresh --seed` - apply migrations
- `buddy make:migration [name]` - hand-write a migration instead
- `buddy make:factory [name]` - standalone factory
- `buddy seed` - seed every model carrying a `useSeeder` trait

The framework directory `storage/framework/defaults/app/Models/` holds 119, and that catalog is grouped in `references/seeding-and-builtin-catalog.md`.

## Disclosed References

Load these reference files only when the task touches their scope:

- [Model Seeding and Built-in Model Categories](references/seeding-and-builtin-catalog.md) - Database seeding workflow, factory usage, and categorized overview of built-in framework models.

## Gotchas
- **No code generation step for models.** `defineModel()` calls `createModel()`
  from bun-query-builder at runtime, so a model is queryable the moment you save
  it. Only migrations are generated.
- **Migrations come from models.** Change the model, run `buddy generate:migrations`,
  review the SQL, then `buddy migrate`. Editing a generated migration by hand
  will be overwritten by the next diff.
- **`commentable`, not `commentables`.** `define-model` only checks the singular
  key. The plural spelling used to type check while leaving the trait inert.
- **Seeding can be model-declared.** `useSeeder` sets the count and fixtures;
  attribute factories produce values. Application `Seeder` classes under
  `database/seeders` are also supported for ordered bootstrap work.
- **`hidden` is serialization, `guarded` is mass assignment.** They are different
  protections; a password wants both `hidden` and no `fillable`.
- **A fractional number needs its digits declared.** `type: 'number'` maps to a
  decimal column and wins over the validator, and an undeclared decimal is
  `decimal(10,2)`. With `schema.float()` that silently rounds a probability of
  0.6234 to 0.62. `generate:migrations` warns (`-- qb: ... rounded to 2 decimal
  places`). Declare `precision` / `scale` (`precision: 8, scale: 6` for a 0-1
  probability, `precision: 12, scale: 4` for a price), or `type: 'double'` for a
  floating-point column. Adding them to an existing model emits a `MODIFY
  COLUMN` / `ALTER COLUMN ... TYPE`; widening the scale is lossless.
- **Declared validation is enforced on ORM writes**, including quiet writes.
  Type inference also accepts explicit types, factories, and defaults; absence
  of a validator is not a promise that an arbitrary request body is safe.
- Dashboard-highlighted models (`dashboard: { highlight: true }`) appear
  prominently in the admin UI.
- For programmatic model metadata, relationship configs, pivot tables, and
  attribute rule introspection shared by ORM and migrations, see
  `stacks-model-meta` (`@stacksjs/model-meta`).

### Bounded retention jobs

`pruneRetainedData({ models: { Request }, now, batchSize: 500, after })` scans at
most 500 candidates per model. Persist `result.next` in the next queue job and
reuse the same `now` until no cursors remain, even when a page changed zero rows.
This handles mixed SQL/ISO timestamps without skipping candidates. Each bounded
page commits its deletion/anonymization and retention audit together. A dry run
returns cursors without changing records. Omitting `batchSize` retains the CLI's
whole-run behavior. Declare the policy on `traits.gdpr.retention`, publish the
native `GdprRequest` audit model, and run cleanup through durable queue workers.

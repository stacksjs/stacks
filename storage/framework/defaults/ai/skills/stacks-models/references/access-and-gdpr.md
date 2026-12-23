# Model Access Control, Dashboard Config, Sensitive Fields, and GDPR

Deep reference for `stacks-models`. Load when configuring `useApi` middleware/roles/policies, `dashboard` model UI options, `encrypted`/`sensitive` columns, or GDPR personal data / bounded retention jobs.

## Table of Contents

- [Encrypted and sensitive columns](#encrypted-and-sensitive-columns)
- [Dashboard model configuration](#dashboard-model-configuration)
- [`useApi` middleware, roles, row scoping, and policies](#useapi-middleware-roles-row-scoping-and-policies)
- [Personal data (GDPR) and bounded retention](#personal-data-gdpr-and-bounded-retention)

## Encrypted and sensitive columns

- `encrypted: true` encrypts on model writes and decrypts on model reads. Raw query-builder calls (`db.insertInto`/`db.selectFrom`) see ciphertext unless wrapped with `encryptRow(table, row)` / `decryptRow(table, row)` / `decryptRows(table, rows)` from `@stacksjs/orm` (`encryptedColumns(table)` lists them).
- `sensitive: true` is the regulated-text preset: encrypts at rest, hides from default API output, registers the attribute name for log redaction, marks `personal` (preserving explicit GDPR flags like `export: false`), excludes from search, and audits reads under `hipaa`.
- Generated `index`/`show` routes include a sensitive field only when an authenticated caller requests `?fields=` and the model lists it in `traits.useApi.sensitiveFields`. Custom actions use `makeVisible()` after authorization.

## Dashboard model configuration

Top-level `dashboard` options on `defineModel()`:

- `highlight: true` - features the model in the admin UI.
- `access: false` - excludes the model from generic dashboard catalogs/counts/search and generic model-browser CRUD Actions (leaves direct ORM, named Actions, and `useApi` routes untouched). `enabled: false` only hides the sidebar link.
- `roles: ['admin']` - hides the sidebar row AND appends `role:admin` to generated `useApi` routes (unless an ability sets its own `role:` or explicitly empties middleware; set `enforce: false` to hide the sidebar row without altering API middleware).
- `columns: ['name', 'email', 'team', 'createdAt']` - column list and order in dashboard tables.
- `writes: ['update', 'destroy']` - operator CRUD capabilities in the dashboard when different from `useApi.routes` (never widens the public API).
- `fields: { amount: { label: 'Total', format: 'money', help?, input?, accept? } }` - formats (`money`, `number`, `percent`, `bytes`, `duration`, `date`, `datetime`, `badge`, `link`, `image`, `code`, `text`) and inputs (`text`, `longtext`, `email`, `url`, `markdown`, `upload`).
- `actions: [{ name: 'ship', action: 'Actions/Orders/ShipOrderAction', label?, icon?, confirm?, destructive?, on?: 'record' | 'row' | 'bulk', when?, fields? }]` - custom record/bulk actions whose form builds from the action's `validations`.

## `useApi` middleware, roles, row scoping, and policies

- **`security.api.models` / `STACKS_MODEL_APIS`:** selects which `useApi` models publish routes (`all`, `own`, `none`, or named models).
- **Default middleware is `auth` on both reads and writes.** Four declaration forms:
  - `middleware: ['auth']` (every ability)
  - `middleware: []` (all public; warns at boot)
  - `middleware: { read: [], write: ['auth'] }` (`read` = index/show, `write` = store/update/destroy)
  - `middleware: { write: ['auth'], destroy: ['auth', 'role:admin'] }` (per-ability; unspecified abilities stay on `auth`)
- **Row-level ownership fails closed (`security.api.rowScoping: 'deny'`):** models without a `team_id`/`user_id` column, an `ownership` resolver from `@stacksjs/orm` (`customerOwnership`, `selfOwnership`, `siteOwnership`, `teamMembershipOwnership`, `parentOwnership`), or explicit `ownership: false` get NO `store`/`update`/`destroy` routes (404 is policy, not a bug).
- **Policies (`app/Policies/<Model>Policy.ts` or `app/Gates.ts` `policies`):** generated routes consult `viewAny` (index), `view` (show), `create` (store), `update` (update), `delete` (destroy & bulk-delete). Missing methods on a registered policy refuse with 403. In custom code use `Gate.inspectFor(modelName, ability, user, row)` or `Gate.allowsFor(...)`.
- Generated `store`/`update` accept both `camelCase` and `snake_case` spellings of fillable attributes and `belongsTo` foreign keys.

## Personal data (GDPR) and bounded retention

Full guide: `docs/guide/gdpr.md`.

```ts
belongsTo: ['Customer'],
traits: {
  gdpr: {
    subject: { via: 'Customer' }, // or 'user_id', ['a_id', 'b_id'], { column, where }, { email: 'col' }
    erasure: 'anonymize',         // default | 'delete' | 'keep'
    retention: { days: 3650, action: 'anonymize' },
    basis: 'legal_obligation',
    purpose: 'Order fulfilment, kept for tax and accounting',
  },
},
attributes: {
  deliveryAddress: { personal: true, validation: { rule: schema.string() } },
},
```

- `subject` defaults to `id` on `User` and the `belongsTo: ['User']` FK elsewhere. Any model belonging to `User` with no `gdpr` trait is flagged unclassified by `buddy gdpr:register`.
- `NOT NULL` enum or timestamp personal fields must specify `personal: { anonymize: <value> }`.
- Exports from `@stacksjs/orm`: `exportSubjectData`, `eraseSubject({ dryRun })`, `pruneRetainedData`, `resolveGdprPlan`, `renderProcessingRegister`, `anonymizedRows(model, rows)`. CLI: `buddy gdpr:export|erase|prune|register|register:check`.
- **Bounded retention jobs:** `pruneRetainedData({ models: { Request }, now, batchSize: 500, after })` commits per page and returns `result.next` cursors; persist cursors and reuse the same `now` across queue jobs until drained.

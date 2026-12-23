---
name: stacks-actions
description: Use for Stacks server actions - app/Actions/, useApi CRUD, 896 default framework actions, and registration. Covers @stacksjs/actions.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Actions

Server actions are thin HTTP/event boundary units under `app/Actions/` (overriding matching paths in `storage/framework/defaults/app/Actions/`).

## Disclosed References

Load only when your task touches that area:

- [HTML Form Responses, Precognition, Resource Contract, and Default Actions](references/forms-and-defaults.md) - automatic 303 flash redirects for HTML forms (`refuse()`, `notice`, `next`, `requestContext.error`/`old`), Precognition validation probes, per-action `dependencies`, resource show/update/destroy 404/422/409 contract, and built-in default action families.

## Key Paths

- App actions: `app/Actions/<Domain>/` (`buddy make:action <Name>`)
- Default actions: `storage/framework/defaults/app/Actions/`
- Core runtime & pipeline: `storage/framework/core/actions/src/action.ts`, `storage/framework/core/router/src/stacks-router.ts`

## Creating an Action

In booted app actions under `app/Actions/`, auto-imported globals (`Action`, `response`, `schema`, models) listed in `storage/framework/auto-imports/RUNTIME.md` can be used bare; framework defaults and standalone scripts keep explicit imports:

```typescript
// app/Actions/Widgets/CreateWidgetAction.ts
import { toSnakeCaseKeys } from '@stacksjs/orm'

export default new Action({
  name: 'Create Widget',
  method: 'POST',
  model: Widget,
  validations: {
    title: { rule: schema.string().min(1).max(120) },
    email: 'UniqueEmail',                              // custom app/Validators/ name or alias
    slug: 'Unique:widgets,slug',                       // parameterized validator
    handle: ['ValidHandle', 'ReservedWord'],           // ordered list
  },

  async authorize(request) {
    return (await request.user()) !== null             // false -> 403, or return a Response
  },

  async handle(request) {
    // Let `request` infer its type from `validations`/`model` (do not widen to `any`)
    const widget = await Widget.create(toSnakeCaseKeys(request.all()))
    return response.created(widget)
  },
})
```

- **Execution order:** `validations` (sync schema rules first, then custom `app/Validators/` hooks) -> `authorize` -> `before` -> `handle`.
- **`validations` vs `model`:** declared `validations` run automatically before `handle()`; attaching `model` alone requires calling `await request.validate()` inside `handle()`.
- **Routing:** keep `routes/*.ts` to 1 route per line using lazy string paths (`route.post('/widgets', 'Actions/Widgets/CreateWidgetAction')`), or pass an imported Action to `createTypedRouter()` when you want zero-generation `createTypedClient` inference.

## Auto-Generated CRUD (`useApi` Trait)

Declaring `traits: { useApi: { uri: 'products', routes: ['index', 'store', 'show', 'update', 'destroy'] } }` on a model registers REST endpoints at runtime (`/api/products`, `/api/products/{id}`) with zero generated action files. Generated routes enforce model `middleware` (defaults to `auth`), `dashboard.roles`, per-row policies, and `security.api.rowScoping: 'deny'`.

## Gotchas

- **Do not annotate `handle(request: any)`:** let `Action` infer typed inputs from `validations` and `model`.
- **Use `refuse()` for domain errors in form-facing actions** instead of hand-rolling `response.json({ error }, 400)` so HTML forms redirect cleanly with flash state while API callers still receive JSON.
- **`useApi` write routes fail closed (404)** when a model declares no owner (`team_id`/`user_id`, `ownership` resolver, or `ownership: false`); see `stacks-models`.
- **Use bare auto-imports in `app/Actions/`** for names in `storage/framework/auto-imports/RUNTIME.md`, and run `./buddy generate:types` after adding a new action file so string route targets type-check.
- **Keep domain logic under `app/<Domain>/`** and actions thin at the HTTP boundary; return `response.*` helpers (or a raw `Response` with `apiResponse: false` when owning exact headers/status).
- **Invoking named actions from core packages:** use `stacks-action-runner` (`@stacksjs/action-runner` `runNamedAction()`) from queue/scheduler/DNS packages instead of importing `@stacksjs/actions` directly.

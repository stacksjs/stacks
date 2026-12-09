---
title: Authorization
description: How a Stacks app decides what a signed-in account may do - gates and policies, roles and permissions, disabling an account when someone leaves, the middleware that guards a route, and rows scoped to their owner.
---
# Authorization

Authentication says who is asking. Authorization says whether they may. A Stacks app answers that in four places, and most apps use all of them:

| Where | Answers | Declared in |
| --- | --- | --- |
| Gates | "May this account do this?" | `app/Gates.ts` |
| Policies | "May this account do this to this row?" | `app/Policies/` |
| Roles and permissions | "What has this account been granted?" | the database, through `@stacksjs/auth` |
| Row ownership | "Which rows are this account's?" | the model |

Routes generated for a model are closed until you open them. Everything else is yours to guard, and the middleware below is how.

## Gates

A gate is a named question with a function that answers it. Gates live in `app/Gates.ts`:

```ts
// app/Gates.ts
import type { GateUser } from '@stacksjs/auth'
import { defineGates } from '@stacksjs/auth'
import { hasAnyRole } from '@stacksjs/auth/rbac'

export default defineGates({
  gates: {
    'export-reports': async (user: GateUser | null) => {
      return user !== null && await hasAnyRole({ id: Number(user.id) }, ['admin', 'analyst'])
    },
  },
})
```

Ask a gate with the user as the second argument:

```ts
import { Gate } from '@stacksjs/auth'

if (await Gate.allows('export-reports', user)) {
  // ...
}

await Gate.authorize('export-reports', user) // throws when the answer is no
```

- **A gate nobody defined answers no.** So does every gate when `app/Gates.ts` fails to load, and the error is logged.
- **`Gate.authorize` throws an `AuthorizationException`**, which the router turns into a 403. A gate can answer with `AuthorizationResponse.denyAsNotFound()` instead, for a 404 that does not admit the row exists.
- **A `before` callback can decide first.** Returning `true` or `false` settles the check, and `null` passes it on. An `after` callback that returns a boolean overrides the result, which is how to switch everything off at once.
- The file is loaded when the app boots, for every entry point: a request, `buddy seed`, a scheduled job, a command.

### Decide by role, not by email address

A new app's `app/Gates.ts` admits an account to `access-admin` and `edit-settings` only when it holds `admin`, `superadmin`, `super-admin` or `owner`: the roles the dashboard treats as an administrator's. `buddy seed:admins` gives the addresses listed under `admins` in `config/auth.ts` the `admin` role.

An email address is not proof of who someone is. Anyone can register an address at any domain, and it is not verified unless the app asks for that. A gate like the sample's before [#3607](https://github.com/stacksjs/stacks/issues/3607), `user?.email?.endsWith('@example.com')`, lets anyone in who signs up with such an address. An app made before then still has that gate in its own `app/Gates.ts`, so replace it with a role check like the one above.

## Policies

A policy collects the questions about one model in a class. `buddy make:policy` writes one and registers it:

```bash
./buddy make:policy OrderPolicy --model=Order
```

```ts
// app/Policies/OrderPolicy.ts
import type { GateUser } from '@stacksjs/auth'
import { BasePolicy } from '@stacksjs/auth'

interface Order {
  id: number
  user_id: number
}

export default class OrderPolicy extends BasePolicy<Order> {
  view(user: GateUser | null, order: Order): boolean {
    return user?.id === order.user_id
  }

  delete(user: GateUser | null, order: Order): boolean {
    return user?.id === order.user_id
  }
}
```

- The method names are `viewAny`, `view`, `create`, `update`, `delete`, `restore` and `forceDelete`, with an optional `before` that can answer for all of them.
- A file named `<Model>Policy.ts` under `app/Policies/` is found by its name. An entry under `policies` in `app/Gates.ts` wins over the name.
- The routes generated for a model ask its policy before they answer.

To ask a policy from your own code, name the model, because a row from a query is a plain object and does not say which model it came from:

```ts
const verdict = await Gate.inspectFor('Order', 'delete', user, order)
if (verdict && !verdict.isAllowed)
  return response.json({ message: verdict.message }, 403)
```

`inspectFor` returns `null` when the model has no policy, so "nobody has an opinion" is never mistaken for "yes" or "no". `Gate.allowsFor` is the same question as a boolean, and reads a missing policy as allowed.

## Roles and permissions

A role is a name, and a permission is a name. An account holds roles, a role holds permissions, and an account can hold a permission directly.

```ts
import { assignRole, createPermission, createRole, givePermission, givePermissionToRole, hasPermission, hasRole } from '@stacksjs/auth'

await createRole('editor')
await createPermission('posts.publish')
await givePermissionToRole('editor', 'posts.publish')

await assignRole(user, 'editor')
await hasRole(user, 'editor') // true
await hasPermission(user, 'posts.publish') // true, through the role

await givePermission(user, 'billing.refund') // an exception, for this account only
```

- A granted permission may end in a wildcard: `posts.*` covers `posts.publish`, and `*` covers everything.
- Answers are cached in each server process for 30 seconds (`rbacCacheTtl` in `config/auth.ts`). For a decision that must see a grant removed a moment ago, ask with `hasFreshRole` or `hasFreshPermission`.
- A new account holds no role. Nothing is granted by registering.

### Administrators

List the addresses that administer the app, and `buddy seed:admins` gives each one the admin role, creating the account when there is none:

```ts
// config/auth.ts
admins: ['ops@example.com'],
```

```bash
./buddy seed:admins
```

It is safe to run on every deploy. It never takes a role away, so removing an address from the list does not remove that account's access. Do that in an [access review](/compliance/access-reviews).

By default the dashboard's own API needs a signed-in account with the `admin`, `superadmin`, `super-admin` or `owner` role. A local deployment is the exception: there it is open, so the dashboard works without signing in.

## Offboarding

When someone leaves, disable their account. It stays, with its history, its rows and its roles, but nothing signs it in until it is enabled again:

```bash
./buddy user:disable former@example.com   # or the account's id
./buddy user:enable former@example.com
```

In the dashboard, a user's page has **Disable account**, and **Enable account** once it is disabled. Disabling the account you are signed in with is refused there: ask another administrator. From code:

```ts
import { disableUser, enableUser, isUserDisabled } from '@stacksjs/auth'

const result = await disableUser(user.id) // null when there is no such account
// { changed: true, disabledAt: Date, revokedApiKeys: 1 }, and changed: false when it already was disabled

await isUserDisabled(user.id) // true
await enableUser(user.id)
```

Disabling sets `users.disabled_at` and, in the same transaction, ends everything the account holds:

- every session, so it is signed out of every browser
- its access tokens, their refresh tokens, and its remember-me tokens
- the sign-in links, password reset links and two-factor challenges it has not used
- what it granted other apps through OAuth, and their pending authorization codes
- the API keys it owns

If one step fails, none of it happens. Like a password reset, it also moves the account's `password_changed_at`, so a token issued before then stays refused after the account is enabled.

While it is disabled, every way in is refused: a password on either guard, the OAuth password grant, a magic link, a passkey, a second factor, social sign-in, and `Auth.loginUsingId` from your own code. The right password is answered like a wrong one, so the sign-in form does not tell anyone which accounts are disabled. A session, token or API key made for it anyway, by code that skips signing in, is refused where it is used. No API key can be created for it, and it is sent no sign-in or password reset link.

Enabling it lets it sign in again and gives back nothing that disabling ended: the person signs in afresh, and is given new API keys if they still need them. Its roles stay through both, so enabling restores the access it had. Remove a role as well if that should not come back.

`users.disabled_at` is one of the `users` columns `buddy migrate` adds itself. Until it has run, no account is disabled, and `disableUser` throws `DisabledAtMissingError`, whose message says to run it.

## Guarding a route

Middleware does the asking before the action runs:

| Middleware | Passes when | Otherwise |
| --- | --- | --- |
| `auth` | the request carries a valid token or session | 401 |
| `can:export-reports` | the gate allows it | 403 |
| `can:update,post` | the gate or policy allows it for the row behind the `post` route parameter | 403 |
| `role:admin,owner` | the account holds any one of the roles | 403 |
| `permission:posts.publish` | the account holds any one of the permissions | 403 |
| `abilities:orders:read,orders:write` | the token carries every listed ability | 403 |
| `verified` | the account's email address is verified | 403 |

```ts
route.get('/reports/export', 'Actions/ExportReportsAction').middleware('auth').middleware('can:export-reports')
```

`role`, `permission` and `abilities` answer 401 when nobody is signed in. `!` in front of a name inverts it, so `'!auth'` is a route for guests only.

### Routes generated for a model

A model with the `useApi` trait gets REST routes without a route file. Only the models in `app/Models/` publish theirs, unless `api.models` in `config/security.ts` says otherwise. The routes are protected before you write anything:

- **Every generated route needs a signed-in user.** Without a `middleware` setting, reads and writes both get `auth`.
- **Rows are scoped to their owner.** A model with a `user_id` column lists, shows and changes only the caller's rows, and one with `team_id` only the active team's. Someone else's row is a 404, and a create is stamped with the caller as owner whatever the request says.
- **A model with no owner gets no write routes**, because any signed-in account could otherwise change any row. That is `api.rowScoping: 'deny'` in `config/security.ts`.

To open reads and keep writes closed, say so for each side:

```ts
traits: {
  useApi: {
    uri: 'products',
    middleware: { read: [], write: ['auth', 'role:admin'] },
  },
},
```

When the owner is not a `user_id` or `team_id` column, declare it:

```ts
ownership: {
  field: 'host_profile_id',
  resolve: async user => (await hostProfileOf(user))?.id,
  bypass: user => user.is_staff === true,
},
```

`ownership: false` says the model has no owner on purpose, such as a public catalog.

### Token abilities

A token can be limited to what it needs. A token made without abilities gets `['*']`, every ability:

```ts
const token = await Auth.createToken(user, 'reporting', ['orders:read'])
```

Check it with the `abilities` middleware, or in an action with `await request.tokenCan('orders:read')`. A token cannot create a token with abilities it does not hold itself.

## What is recorded

- **Support access** to an account is written to `auth_privileged_audits`, a hash chain: when it started and why, each request made, and when it ended. See [Audit Logging](/compliance/audit-logging).
- **Granting or removing a role or a permission** is written to `security_events`, a hash chain, when it changes what an account or a role holds: who did it, to which account, the role or permission, and when. It is on under a compliance profile, or with `securityEvents: true` in `config/auth.ts`. See [Security events](/compliance/audit-logging#security-events).
- **Disabling or enabling an account** is written there too, as `user:disabled` or `user:enabled`, with each API key it revoked as `api-key:revoked`. A sign-in refused because the account is disabled is `user:login-failed` with the reason `disabled`.

## What an audit asks

| Requirement | SOC 2 | HIPAA | What does it in Stacks |
| --- | --- | --- | --- |
| Access is granted by role, and only what the job needs | CC6.3 | 164.308(a)(4), 164.312(a)(1) | roles and permissions, gates, policies |
| Data is reached only by those it belongs to | CC6.1 | 164.312(a)(1) | signed-in routes by default, rows scoped to their owner |
| Someone reviews who has access | CC6.2, CC6.3 | 164.308(a)(4)(ii)(C) | `buddy access:review` lists every account with its roles and direct permissions |
| Access is removed when it is no longer needed | CC6.2 | 164.308(a)(3)(ii)(C), 164.312(a)(1) | [disabling the account](#offboarding), which revokes its sessions, tokens and API keys at once; removing a role, by the reviewer; an API key that expires within [`apiKeys.maxLifetime`](/security/authentication#api-keys), 90 days under a compliance profile |

The review itself is a person's work. See [Access Reviews](/compliance/access-reviews) for how to run one and what to keep.

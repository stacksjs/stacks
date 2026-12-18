---
title: "Auth skill"
description: "Use when implementing authentication, authorization, passkeys, TOTP/2FA, RBAC, gates, policies, session auth, token management, email verification, password resets, or rate limiting in a Stacks application. Covers the @stacksjs/auth package, config/auth.ts, app/Gates.ts, and app/Middleware/."
---
# Auth

`stacks-auth` · Native Stacks · model-invoked

Use when implementing authentication, authorization, passkeys, TOTP/2FA, RBAC, gates, policies, session auth, token management, email verification, password resets, or rate limiting in a Stacks application. Covers the @stacksjs/auth package, config/auth.ts, app/Gates.ts, and app/Middleware/.

Read the skill for the implementation workflow and its current signatures. The
[Native capabilities](/skills/platform/native) catalog maps the package to
source and retained evidence; driver limits are explicit.

## Inside the skill

- Key Paths
- Changing the sign-in flow: `buddy make:auth`
- Source Files
- Two-Factor Authentication (authenticator.ts)
- Auth Cookies (`@stacksjs/auth/cookie`)
- Session Auth (session-auth.ts)
- Automatic logoff (session-policy.ts)
- When the database fails
- Required MFA (mfa-policy.ts, mfa.ts)
- Password policy (password-policy.ts, password-checks.ts)
- API key lifetime (api-key-policy.ts, api-keys.ts)
- Last sign-in and access reviews
- Disabled accounts
- Security events
- Durable database browser sessions
- Auth Middleware (middleware.ts)
- Configuration
- Middleware Aliases (app/Middleware.ts)
- Application Gates (app/Gates.ts)
- Default API Routes
- User Model Traits
- Disclosed References
- Gotchas
- Build
- Native account workflows
- Provider and entrypoint boundaries

## Supporting references

- [ACCOUNT-WORKFLOWS.md](https://github.com/stacksjs/stacks/blob/main/storage/framework/core/auth/skills/stacks-auth/ACCOUNT-WORKFLOWS.md)
- [references/api-reference.md](https://github.com/stacksjs/stacks/blob/main/storage/framework/core/auth/skills/stacks-auth/references/api-reference.md)
- [references/enterprise-and-mcp.md](https://github.com/stacksjs/stacks/blob/main/storage/framework/core/auth/skills/stacks-auth/references/enterprise-and-mcp.md)

## Using it

This skill is **model-invoked**. Your agent can select it for matching tasks, and you can call it directly.

```text
/stacks-auth
```

Source: [`stacks-auth/SKILL.md`](https://github.com/stacksjs/stacks/blob/main/storage/framework/core/auth/skills/stacks-auth/SKILL.md).

It ships in `@stacksjs/defaults` with its supporting files. Run
`buddy setup:ai` to refresh the agent setup. Override it per project with
`app/Skills/stacks-auth/SKILL.md`. See [Using skills](/skills/using).

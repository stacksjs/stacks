---
name: stacks-env
description: Use for env vars - typed proxy, auto-coercion, .env loading, X25519/AES encryption. Covers config/env.ts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Environment

Typed, auto-coercing `env` proxy, `.env` layered loading with X25519 + HKDF-SHA-256 + AES-256-GCM encryption, environment-gated remote integrations, tenant isolation, and CLI tooling.

## Key Paths

- Core package: `storage/framework/core/env/src/` (`index.ts`, `runtime.ts`, `utils.ts`, `plugin.ts`, `parser.ts`, `cli.ts`, `crypto.ts`, `types.ts`)
- Config & types: `config/env.ts`, `storage/framework/types/env.d.ts`, `.env`, `.env.example`

## Core Usage

```typescript
import { defineEnv, env, initializeIntegration, withholdEnv } from '@stacksjs/env'
import { schema } from '@stacksjs/validation/runtime'

// 1. Read typed/coerced vars (all properties are T | undefined)
env.APP_ENV   // string | undefined
env.DEBUG     // boolean | undefined (auto-coerced)
env.PORT      // number | undefined (auto-coerced)

// 2. Declare app-specific vars in config/env.ts (never write `declare module '@stacksjs/env'`)
export default defineEnv({
  STRIPE_WEBHOOK_SECRET: { validation: schema.string(), default: '' },
  BILLING_RETRIES: { validation: schema.number(), default: 3 },
})

// 3. Gate telemetry/analytics/error-reporting off local & CI boxes
initializeIntegration(config.bughq, ({ environment }) => installBugHq({ key: config.bughq.key, environment }))

// 4. Withhold keys from a spawned child (delete process.env.X reloads from .env in child)
await runAction(Action.BuildIos, { env: withholdEnv(['MOBILE_URL']) })
```

## Quick CLI Reference

- `buddy env:get <KEY>` / `buddy env:get --all --format json` / `buddy env:set <KEY> <VALUE>`
- `buddy env:encrypt` / `buddy env:decrypt` / `buddy env:keypair` / `buddy env:rotate`
- `buddy env:check [--file .env.production]`

## When to Read References

- Open [references/encryption-and-cli.md](references/encryption-and-cli.md) for `StacksEnv` details, runtime/CI detection (`isBun`, `provider`), `initializeIntegration` allowlist rules, `autoLoadEnv`/`environmentFiles`/`environmentFileName`/`parse`, X25519/AES encryption & `resolveEnvPrivateKey`, shared-server tenant isolation (`partitionTenantEnv`), and the `/api/dashboard/environment` + `updateEnvironmentLayers()` contract.

## Gotchas

- **Use `env.DEBUG`, never `Bun.env.DEBUG`:** `Bun.env.X` is untyped raw strings, so `Bun.env.DEBUG` is `'false'` (truthy). `env` coerces booleans and declared numeric settings; every key is `| undefined`.
- **Short environment names:** `dev`, `stage`, and `prod` fold onto `development`, `staging`, and `production`, and `environmentFileName()` finds `.env.<env>` under either spelling; `local`, `development`, and `test` are never folded together.
- **One-off scripts on production servers:** `bun -e "..."` inside a release skips the app's config/env preload (leaving `config.<app>` undefined). Write a temporary `.ts` file inside `/var/www/<site>/current`, run `bun ./script.ts`, then delete it.
- **Child processes reload `.env`:** `delete process.env.X` before spawning is undone when Bun/Stacks loads `.env` in the child (`#3028`); pass `withholdEnv(['KEY'])` (`STACKS_ENV_WITHHOLD`) instead.
- **Shared-server tenant leaks:** `buddy deploy` ships the env file as each site's `.env`; supply a private tenant roster (`STACKS_CLOUD_TENANTS` or `tenants.json`) so foreign `TENANT_*` keys are stripped and flagged by `buddy env:check`.
- **Whole-file decryption fails closed:** `getEnv()` and `buddy deploy` refuse incomplete decryption when `.env.keys` or `DOTENV_PRIVATE_KEY_<ENV>` is missing. Never commit `.env` (commit `.env.example`).
- **Bun loads `.env` natively** (no `dotenv` package needed); `autoLoadEnv()` loads least-to-most-specific (`.env` -> `.env.local` -> `.env.<effectiveEnv>` -> `.env.<effectiveEnv>.local`) while preserving existing shell vars unless `overload: true`.

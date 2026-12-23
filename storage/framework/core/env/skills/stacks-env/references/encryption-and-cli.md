# Environment Runtime, Gating, Encryption, Tenant Isolation, and CLI Reference

## Contents
- [Typed proxy and `config/env.ts`](#typed-proxy-and-configenvts)
- [Runtime and CI provider detection](#runtime-and-ci-provider-detection)
- [Remote integration environment gating](#remote-integration-environment-gating)
- [`.env` loading, parser, and withholding keys](#env-loading-parser-and-withholding-keys)
- [Encryption (`X25519` + `AES-256-GCM`) and key resolvers](#encryption-x25519--aes-256-gcm-and-key-resolvers)
- [CLI commands](#cli-commands)
- [Tenant isolation on shared servers](#tenant-isolation-on-shared-servers)
- [Dashboard environment editor](#dashboard-environment-editor)

## Typed proxy and `config/env.ts`

```typescript
import { defineEnv, env } from '@stacksjs/env'
import { schema } from '@stacksjs/validation/runtime'

// config/env.ts - declares and types app-specific vars automatically via storage/framework/types/env.d.ts
export default defineEnv({
  STRIPE_WEBHOOK_SECRET: { validation: schema.string(), default: '' },
  BILLING_RETRIES: { validation: schema.number(), default: 3 },
  DEPLOY_TARGET: { validation: schema.enum(['staging', 'production']), default: 'staging' },
})
```

- `StacksEnv` covers 100+ framework variables (`APP_NAME`, `APP_ENV`, `APP_KEY`, `APP_URL`, `DEBUG`, `PORT`, `DB_CONNECTION`, `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME`, `DB_PASSWORD`, `AWS_ACCESS_KEY_ID`, `STRIPE_SECRET_KEY`, `MAIL_MAILER`, `QUEUE_DRIVER`, `REDIS_HOST`, etc.) without a catch-all index signature.
- Every property may be `undefined`. `env` coerces `'true'`/`'false'` case-insensitively and coerces framework-declared / `schema.number()` / numeric-suffix settings to numbers; IDs, codes, and leading-zero strings stay strings unless declared numeric.
- Never write a manual `declare module '@stacksjs/env'` block - `storage/framework/types/env.d.ts` already extends `StacksEnv` from `config/env.ts`.

## Runtime and CI provider detection

```typescript
import {
  hasTTY, hasWindow, isBun, isCI, isColorSupported, isDebug, isLinux, isMacOS,
  isMinimal, isNode, isWindows, platform, provider, providerInfo, runtime, runtimeInfo,
} from '@stacksjs/env'
// provider: 'github-actions' | 'gitlab-ci' | 'circleci' | 'travis' | 'jenkins' | 'vercel' | 'netlify' | 'heroku' | 'aws' | 'azure' | 'cloudflare' | 'railway' | 'render' | ...
// Note: isNode checks Node-compatible process properties and may also be true under Bun.
```

## Remote integration environment gating

Gate telemetry, error reporting, analytics, and log shipping through `@stacksjs/env` so local/CI runs never pollute production (`stacksjs/stacks#2792`):

```typescript
import { initializeIntegration } from '@stacksjs/env'

const result = initializeIntegration(config.bughq, ({ environment }) =>
  installBugHq({ key: config.bughq.key, environment }))
if (!result.initialized)
  log.debug(`BugHQ not installed: ${result.gate.reason}`)
```

Adapters extend `EnvironmentGatedIntegration` so apps declare only `enabled` and `environments` (no sibling `environment` option):

| Configuration | Result |
|---|---|
| `environments` omitted | `REMOTE_TELEMETRY_ENVIRONMENTS` (`['production', 'staging']`) |
| `environments: []` | Off everywhere without removing credentials |
| `enabled: false` | Off always (checked before allowlist) |
| `enabled: true` | Does **not** bypass the allowlist |
| `APP_ENV` unset/malformed | Off with `reason: 'environment-unknown'` |

- Reads `APP_ENV` only, at call time (never falls back to `NODE_ENV`, never freezes at import time; `stacksjs/stacks#2581`).
- Short names `prod`, `stage`, and `dev` fold onto `production`, `staging`, and `development`. `local`, `development`, and `test` are never folded together.
- Browser integrations (e.g., AnalyticsHQ `data-environment`) receive only the resolved public label, never secrets. `APP_ENV` prevents accidents; it is not a security boundary.

## `.env` loading, parser, and withholding keys

```typescript
import {
  applyWithheldEnv, autoLoadEnv, envPlugin, environmentFileName, environmentFiles,
  loadEnv, parse, withholdEnv,
} from '@stacksjs/env'

const loaded = loadEnv({ path: '.env', overload: false }) // { loaded, errors }
autoLoadEnv() // .env, .env.local, .env.<effectiveEnv>, .env.<effectiveEnv>.local
environmentFiles(activeEnvName(), projectRoot) // existing files in load order (last wins)
environmentFileName('stage', projectRoot) // resolves either .env.stage or .env.staging
envPlugin() // Bun preload plugin

// Parse raw content with optional decryption key
const { parsed, errors, skippedEncrypted } = parse(envContent, { privateKey: '...' })

// Keep a key out of a child process (delete process.env.X fails because Bun reloads .env from disk, #3028)
await runAction(Action.BuildIos, { env: withholdEnv(['MOBILE_URL']) }) // sets STACKS_ENV_WITHHOLD
// Non-Stacks child calls applyWithheldEnv() before reading config
```

## Encryption (`X25519` + `AES-256-GCM`) and key resolvers

```typescript
import {
  aesDecrypt, aesEncrypt, decryptValue, encryptValue, generateKeypair,
  getPrivateKey, isValidPublicKey, publicKeyMatchesPrivateKey, resolveEnvPrivateKey,
} from '@stacksjs/env'

const sym = aesEncrypt(plaintext, password)
const plain = aesDecrypt(sym, password)

const keypair = generateKeypair()
isValidPublicKey(keypair.publicKey) // true only for canonical current X25519 public metadata
publicKeyMatchesPrivateKey(keypair.publicKey, keypair.privateKey) // validates pair without throwing
const cipher = encryptValue(value, keypair.publicKey)
const decoded = decryptValue(cipher, keypair.privateKey)
```

- `isValidPublicKey()` rejects private, legacy, malformed, or noncanonical public metadata; strict committed-env checks reject bad metadata and any non-empty private-key assignment (even encrypted).
- `publicKeyMatchesPrivateKey()` guards strict `env:check` and prevents `env:set`/`env:encrypt` from encrypting under a mismatched header. Legacy ciphertext remains readable for migration via `buddy env:rotate`.
- `resolveEnvPrivateKey({ file?, keysFile?, cwd? })` (used by `getEnv`, encrypted writers, strict Buddy checks): order is target-scoped local key (`.env.keys`), target-scoped process key (`DOTENV_PRIVATE_KEY_<ENV>`), generic local key, generic process key. Cached runtime `resolvePrivateKey` stays process-first so tests can override local defaults.

## CLI commands

```bash
buddy env:get APP_NAME                    # single var
buddy env:get --all --format json         # all vars in file as JSON (never process env)
buddy env:set APP_NAME "My App"           # set var
buddy env:encrypt                         # encrypt .env
buddy env:decrypt                         # decrypt .env
buddy env:keypair                         # generate keypair
buddy env:rotate                          # rotate encryption keys
buddy env:check                           # validate env config
buddy env:check --file .env.production    # check specific env file
```

`getEnv()` fails a whole-file read if any encrypted value cannot be decrypted (single plaintext keys remain readable). `buddy deploy` aborts on an unreadable/incomplete environment rather than shipping a partial map.

## Tenant isolation on shared servers

When apps share a server (`cloud.attachTo`), `buddy deploy` ships the env file as every site's `.env`, so a stray `OTHERAPP_API_KEY` leaks to unrelated sites. Supply a private tenant roster (merged by `buddy deploy` and `buddy env:check`):
- `STACKS_CLOUD_TENANTS` (comma/whitespace-separated slugs, kept in CI secret)
- `$STACKS_PRIVATE_DIR/tenants.json`, `~/.config/stacks/tenants.json`, or gitignored `storage/cloud/tenants.json` (JSON array or `{ tenants: [...] }`)
- `tenants` in `config/cloud.ts`'s default wrapper (private forks only)

Prefixes are never inferred without a roster (punctuation ignored: `other-app` matches `OTHERAPP_`). Programmatic helpers: `partitionTenantEnv(values, { self, tenants })`, `stripForeignTenantEnv`, `foreignTenantKeys`.

## Dashboard environment editor

- Guarded `GET`/`PUT /api/dashboard/environment?file=.env` (accepts only files from `environmentFiles()`, else 404). `GET` also returns `keysReadElsewhere` and `Cache-Control: no-store`.
- Write contract: uppercase key + duplicate check, 1 MB cap, rejects null bytes, requires SHA-256 revision from latest read, atomic `0600` temp-file rename, per-file backups under `storage/framework/runtime/dashboard/` (`environment.backup`, `environment.<suffix>.backup`).
- Structured settings pages must call `updateEnvironmentLayers()` so each key writes to the active layer, stays encrypted under that file's public key, and keeps comments/order/backups intact (never ad-hoc `writeFileSync` or raw `fetch`).

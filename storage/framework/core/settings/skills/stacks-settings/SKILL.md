---
name: stacks-settings
description: Typed runtime application settings (`@stacksjs/settings`) with schema validation, transparent AES-GCM encryption at rest, cache-aside invalidation, tenant scoping, and redacted audit events.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, Stacks framework (`@stacksjs/settings`)
allowed-tools: Read, Glob, Grep, Edit, Write, Bash
---

# Stacks Settings

`@stacksjs/settings` manages mutable runtime application settings (admin preferences, API tokens, tenant branding, feature thresholds) stored in a database or memory. Unlike static `config/*.ts` files (`stacks-config`), settings can be updated at runtime, validated against a typed schema, encrypted at rest, cached, and audited.

## Key Exports

| Area | Exports |
|---|---|
| Core API | `defineSettings`, `Settings`, `SettingsManager` |
| Stores | `DatabaseSettingsStore`, `MemorySettingsStore` |
| Crypto & redaction | `encryptSettingPayload`, `decryptSettingPayload`, `isEncryptedPayload`, `REDACTED_VALUE` |
| Errors | `SettingsError`, `SettingsValidationError`, `SettingsEncryptionError` |

## Defining, Persisting, and Reading Settings

```ts
import { Database } from 'bun:sqlite'
import { DatabaseSettingsStore, defineSettings, Settings } from '@stacksjs/settings'

// Wire a persistent SQL store (SQLite, Postgres, or MySQL via `executor`)
const store = new DatabaseSettingsStore({ database: new Database('database/stacks.sqlite') })
await store.ensureSchema()
Settings.useStore(store)

export const BillingSettings = defineSettings('billing', {
  schema: {
    currency: { type: 'string', default: 'USD', enum: ['USD', 'EUR', 'GBP'] },
    trialDays: { type: 'number', default: 14, min: 0, max: 90 },
    webhookSecret: { type: 'string', default: '' },
  },
  encrypted: ['webhookSecret'],
  tenantScoped: true,
  cacheTtl: 60_000,
})

// Write (validates, encrypts secret fields with AES-GCM + AAD, invalidates cache, emits audit event)
await Settings.set(BillingSettings, { currency: 'EUR', webhookSecret: 'whsec_live_123' }, {
  tenantId: 'org_42',
  actor: 'user:7',
})

// Read (typed return value, cache-aside, transparent decryption)
const currency = await Settings.get(BillingSettings, 'currency', { tenantId: 'org_42' })
const all = await Settings.all(BillingSettings, { tenantId: 'org_42' })

// Revert a single key or whole group back to schema defaults
await Settings.forget(BillingSettings, 'trialDays', { tenantId: 'org_42' })
```

### Custom Schemas & Audit Listeners

`defineSettings()` also accepts a custom schema object with `{ defaults, parse | safeParse | validate }` (compatible with Zod, Valibot, or `@stacksjs/validation`). Subscribe to changes with `Settings.onUpdated(listener)` or override the `'settings.updated'` dispatcher with `Settings.useEventDispatcher(fn | null)`. Secret fields listed in `encrypted` are always replaced with `REDACTED_VALUE` (`'[REDACTED]'`) in audit events.

## Gotchas

- **Default store is in-memory:** `Settings` starts with `MemorySettingsStore` until `Settings.useStore(new DatabaseSettingsStore(...))` is configured at app boot.
- **Encryption key resolution:** Encrypted fields require a key via `options.encryptionKey`, `Settings.setEncryptionKey(key)`, or `process.env.APP_KEY`. Missing keys throw `SettingsEncryptionError`; ciphertext is AAD-bound to `${tenantId}:${group}:${key}`, so moving rows across tenants or groups fails decryption.
- **Tenant-scoped groups enforce `tenantId`:** Calling `get`, `all`, `set`, or `forget` without a non-empty `tenantId` on a `tenantScoped: true` group throws `SettingsError`.
- **Lost-update protection:** `Settings.set()` reads current state with `bypassCache: true` before merging and validating, then deletes the cache key on write.
- **Test isolation:** Call `Settings.reset()` between tests to clear definitions, store, cache, encryption key, and audit listeners.
- **Related skills:** `stacks-config`, `stacks-database`, `stacks-cache`, `stacks-security`.

import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { identityAuditEnabled } from '@stacksjs/config/compliance'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

/**
 * A first-party API key: hashed, prefixed, restrictable.
 *
 * Maps the `api_keys` table the auth layer already owns (created by
 * `migrateAuthTables`, listed in `AUTH_TABLES`, so the migration generator
 * leaves it alone) rather than introducing a second one. `@stacksjs/auth`
 * mints, rotates, revokes and verifies keys - `createApiKey`, `rotateApiKey`,
 * `revokeApiKey`, `verifyApiKey` - and the `api` middleware enforces them. What
 * this adds is the model, so keys can be listed, related and queried like any
 * other row (`ApiKey.where('owner_type', 'Team').where('owner_id', id).get()`).
 *
 * The key column holds a SHA-256 digest, never the plaintext: `createApiKey`
 * returns the plaintext once, to the caller, and it is not recoverable. It is
 * `hidden` so it cannot leave through a serialised response, and `guarded` so
 * no mass assignment can set it.
 */
const definition = {
  name: 'ApiKey',
  table: 'api_keys',
  primaryKey: 'id',
  autoIncrement: true,

  traits: {
    useAudit: { transactional: true, enabled: identityAuditEnabled as () => boolean },
    useTimestamps: true,
    // Deliberately no `useApi`.
    //
    // Minting returns the plaintext exactly once, so a generic `store` would
    // write a row nobody holds the key for; revoking has to evict the key from
    // every process's verification cache, which a row update does not; and the
    // owner is a polymorphic `owner_type` / `owner_id` pair, which row scoping
    // on one field cannot express. `@stacksjs/auth` owns all three.
  },

  attributes: {
    /** Stable public id for the key, safe to show and to put in URLs. */
    uuid: {
      order: 1,
      guarded: true,
      validation: { rule: schema.string().max(36) as StringValidatorType },
    },

    /**
     * The owner: the kind of thing it is (`Team`, `Project`, `User`) and its id.
     * Written by `createApiKey`, never by a caller: an owner a request could set
     * is an owner a request could change.
     */
    ownerType: {
      order: 2,
      guarded: true,
      validation: { rule: schema.string().max(255) as StringValidatorType },
      factory: (): string => 'Team',
    },

    ownerId: {
      order: 3,
      guarded: true,
      foreignKey: false,
      validation: { rule: schema.string().max(255) as StringValidatorType },
      factory: (): string => '1',
    },

    name: {
      order: 4,
      fillable: true,
      validation: { rule: schema.string().max(255) as StringValidatorType },
      factory: (faker: Faker): string => `${faker.hacker.noun()} key`,
    },

    /** `secret` (server to server) or `publishable` (browsers, origin-restricted). */
    kind: {
      order: 5,
      guarded: true,
      default: 'secret',
      validation: { rule: schema.string().max(16) as StringValidatorType },
      factory: (): string => 'secret',
    },

    /** The visible prefix the key starts with, e.g. `sk_live_`. */
    prefix: {
      order: 6,
      guarded: true,
      validation: { rule: schema.string().max(64) as StringValidatorType },
    },

    /** SHA-256 of the key. Never serialised, never mass-assignable. */
    keyHash: {
      order: 7,
      hidden: true,
      guarded: true,
      validation: { rule: schema.string().max(64) as StringValidatorType },
    },

    /** The key's last characters, so its owner can tell keys apart. */
    hint: {
      order: 8,
      guarded: true,
      validation: { rule: schema.string().max(80) as StringValidatorType },
    },

    /** JSON array of scopes; `["*"]` for everything. */
    scopes: {
      order: 9,
      type: 'text',
      guarded: true,
      validation: { rule: schema.string() as StringValidatorType },
    },

    /** JSON array of origins a publishable key works from. */
    allowedOrigins: {
      order: 10,
      type: 'text',
      guarded: true,
      validation: { rule: schema.string() as StringValidatorType },
    },

    /** JSON array of IP addresses or CIDR ranges; empty allows any. */
    allowedIps: {
      order: 11,
      type: 'text',
      guarded: true,
      validation: { rule: schema.string() as StringValidatorType },
    },

    expiresAt: {
      order: 12,
      guarded: true,
      validation: { rule: schema.timestamp() as TimestampValidatorType },
    },

    /** Batched by `verifyApiKey`, so it trails real use by up to `usageFlushSeconds`. */
    lastUsedAt: {
      order: 13,
      guarded: true,
      validation: { rule: schema.timestamp() as TimestampValidatorType },
    },

    revokedAt: {
      order: 14,
      guarded: true,
      validation: { rule: schema.timestamp() as TimestampValidatorType },
    },

    /** Set while suspended (`suspendApiKey`): refused, but reinstatable. */
    suspendedAt: {
      order: 15,
      guarded: true,
      validation: { rule: schema.timestamp() as TimestampValidatorType },
    },
  },
} as const

const ApiKeyModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default ApiKeyModel

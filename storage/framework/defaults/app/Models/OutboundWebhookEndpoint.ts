import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

/**
 * A customer's outbound webhook endpoint (stacksjs/stacks#3573).
 *
 * Maps the `outbound_webhook_endpoints` table `@stacksjs/notifications/webhooks` owns
 * (created by `migrateWebhookTables`, runtime-owned, so the migration
 * generator leaves it alone). The webhooks module registers, rotates,
 * enables and disables endpoints - `createWebhookEndpoint`,
 * `rotateWebhookSecret`, `disableWebhookEndpoint`, `enableWebhookEndpoint` -
 * and this model is for reading them like any other row:
 * `OutboundWebhookEndpoint.where('owner_type', 'Team').where('owner_id', String(team.id)).get()`.
 *
 * The signing secrets are encrypted with the app key, `hidden` so they never
 * leave through a serialised response, and `guarded` like every other column:
 * a row written past the module would skip the public-URL check and the
 * secret encryption. Times are unix milliseconds.
 */
export default defineModel({
  name: 'OutboundWebhookEndpoint',
  table: 'outbound_webhook_endpoints',
  primaryKey: 'id',
  autoIncrement: false,

  traits: {
    // The store writes `created_at` itself, as unix milliseconds.
    useTimestamps: false,
    // Deliberately no `useApi`: creation has to check the URL and encrypt
    // the secret, and rotation has to keep the old secret signing for the
    // overlap window. The webhooks module and its dashboard actions own that.
  },

  attributes: {
    id: {
      order: 1,
      guarded: true,
      validation: { rule: schema.string().max(36) },
    },

    /** What owns the endpoint: `Team`, `User`, `Project`... */
    ownerType: {
      order: 2,
      guarded: true,
      validation: { rule: schema.string().max(64) },
      factory: () => 'Team',
    },

    ownerId: {
      order: 3,
      guarded: true,
      foreignKey: false,
      validation: { rule: schema.string().max(64) },
      factory: () => '1',
    },

    /** Public HTTPS, checked at registration and again at every delivery. */
    url: {
      order: 4,
      type: 'text',
      guarded: true,
      validation: { rule: schema.string() },
    },

    /** JSON array of event names; `["*"]` receives every event. */
    events: {
      order: 5,
      type: 'text',
      guarded: true,
      validation: { rule: schema.string() },
    },

    /** The signing secret, encrypted. Never serialised. */
    secret: {
      order: 6,
      type: 'text',
      hidden: true,
      guarded: true,
      validation: { rule: schema.string() },
    },

    /** The secret being rotated out, encrypted; still signs until `previousSecretExpiresAt`. */
    previousSecret: {
      order: 7,
      type: 'text',
      hidden: true,
      guarded: true,
      validation: { rule: schema.string() },
    },

    previousSecretExpiresAt: {
      order: 8,
      type: 'bigint',
      guarded: true,
      validation: { rule: schema.integer() },
    },

    /** `active` or `disabled`. */
    status: {
      order: 9,
      guarded: true,
      validation: { rule: schema.string().max(16) },
      factory: () => 'active',
    },

    /** Failed attempts in a row; reset by a success. */
    failureCount: {
      order: 10,
      type: 'integer',
      guarded: true,
      validation: { rule: schema.integer() },
      factory: () => 0,
    },

    disabledAt: {
      order: 11,
      type: 'bigint',
      guarded: true,
      validation: { rule: schema.integer() },
    },

    disabledReason: {
      order: 12,
      type: 'text',
      guarded: true,
      validation: { rule: schema.string() },
    },

    createdAt: {
      order: 13,
      type: 'bigint',
      guarded: true,
      validation: { rule: schema.integer() },
    },
  },
} as const)

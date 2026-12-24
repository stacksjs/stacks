import type { StacksModelStatic } from '@stacksjs/orm'
import type { IntegerValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

/**
 * One attempt to deliver one webhook event to one endpoint
 * (stacksjs/stacks#3573): the delivery log.
 *
 * Maps the `outbound_webhook_deliveries` table `@stacksjs/notifications/webhooks`
 * owns (created by `migrateWebhookTables`, runtime-owned). Every attempt is
 * its own row, written by `dispatchWebhook` and `deliverWebhook`; the
 * scheduler prunes finished ones after `notification.webhooks.retentionDays`.
 * Read it like any other model:
 * `OutboundWebhookDelivery.where('endpoint_id', id).orderBy('created_at', 'desc').get()`.
 *
 * Every column is `guarded`: the log is a record of what was sent, and only
 * the module writes it. Times are unix milliseconds.
 */
const definition = {
  name: 'OutboundWebhookDelivery',
  table: 'outbound_webhook_deliveries',
  primaryKey: 'id',
  autoIncrement: false,

  traits: {
    // The store writes `created_at` itself, as unix milliseconds.
    useTimestamps: false,
    // No `useApi`: the log is append-only, and redelivery goes through
    // `redeliverWebhook`, which re-sends the same body under the same id.
  },

  attributes: {
    id: {
      order: 1,
      guarded: true,
      validation: { rule: schema.string().max(36) as StringValidatorType },
    },

    /**
     * The endpoint's id. No declared relation: the ORM derives relation keys
     * from model names (`webhook_endpoint_id`), and this column predates the
     * model, so query it directly: `OutboundWebhookDelivery.where('endpoint_id', id)`.
     */
    endpointId: {
      order: 2,
      guarded: true,
      foreignKey: false,
      validation: { rule: schema.string().max(36) as StringValidatorType },
    },

    event: {
      order: 3,
      guarded: true,
      validation: { rule: schema.string().max(128) as StringValidatorType },
    },

    /** The same for every attempt and endpoint of one dispatch; receivers dedupe on it (`X-Webhook-Id`). */
    messageId: {
      order: 4,
      guarded: true,
      validation: { rule: schema.string().max(128) as StringValidatorType },
    },

    /** The exact JSON body that was signed and sent. */
    payload: {
      order: 5,
      type: 'text',
      guarded: true,
      validation: { rule: schema.string() as StringValidatorType },
    },

    /** SHA-256 of the body. */
    payloadHash: {
      order: 6,
      guarded: true,
      validation: { rule: schema.string().max(64) as StringValidatorType },
    },

    attempt: {
      order: 7,
      type: 'integer',
      guarded: true,
      validation: { rule: schema.integer() as IntegerValidatorType },
    },

    /** `pending`, `succeeded` or `failed`. */
    status: {
      order: 8,
      guarded: true,
      validation: { rule: schema.string().max(16) as StringValidatorType },
    },

    statusCode: {
      order: 9,
      type: 'integer',
      guarded: true,
      validation: { rule: schema.integer() as IntegerValidatorType },
    },

    durationMs: {
      order: 10,
      type: 'integer',
      guarded: true,
      validation: { rule: schema.integer() as IntegerValidatorType },
    },

    /** The first bytes of the receiver's answer, or the error. */
    responseExcerpt: {
      order: 11,
      type: 'text',
      guarded: true,
      validation: { rule: schema.string() as StringValidatorType },
    },

    /** When this attempt is due: the next retry, for a pending row. */
    scheduledAt: {
      order: 12,
      type: 'bigint',
      guarded: true,
      validation: { rule: schema.integer() as IntegerValidatorType },
    },

    completedAt: {
      order: 13,
      type: 'bigint',
      guarded: true,
      validation: { rule: schema.integer() as IntegerValidatorType },
    },

    createdAt: {
      order: 14,
      type: 'bigint',
      guarded: true,
      validation: { rule: schema.integer() as IntegerValidatorType },
    },
  },
} as const

const OutboundWebhookDeliveryModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default OutboundWebhookDeliveryModel

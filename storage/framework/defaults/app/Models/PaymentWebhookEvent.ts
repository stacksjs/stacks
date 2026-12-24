import type { StacksModelStatic } from '@stacksjs/orm'
import type { StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

/**
 * A payment webhook delivery already applied. Providers retry until they are
 * answered, so each verified event is recorded here: commerce in the same
 * transaction as the order update it makes, the billing handlers (subscription
 * sync, `onInvoice`, `onSubscription`) once they ran. A retry finds its row
 * and does nothing. Every app that takes payments has the table, commerce on
 * or off.
 */
const definition = {
  name: 'PaymentWebhookEvent',
  table: 'payment_webhook_events',
  primaryKey: 'id',
  autoIncrement: true,

  indexes: [
    {
      name: 'payment_webhook_events_provider_event_unique',
      columns: ['provider', 'event_id'],
      unique: true,
    },
  ],

  // Written by the system on a provider's behalf, never for a caller.
  ownership: false,

  traits: {
    useTimestamps: true,
  },

  attributes: {
    /** The payment driver that verified it: `stripe`, `adyen`, or one you registered. */
    provider: {
      required: true,
      fillable: true,
      validation: {
        rule: schema.string().required().max(64) as StringValidatorType,
      },
    },
    eventId: {
      required: true,
      fillable: true,
      validation: {
        rule: schema.string().required().max(512) as StringValidatorType,
      },
    },
    processedAt: {
      required: true,
      fillable: true,
      validation: {
        rule: schema.timestamp().required() as TimestampValidatorType,
      },
    },
  },

  dashboard: { enabled: false },
} as const

const PaymentWebhookEventModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default PaymentWebhookEventModel

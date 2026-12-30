import type { StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'EmailWebhookEvent',
  table: 'email_webhook_events',
  primaryKey: 'id',
  autoIncrement: true,

  indexes: [
    {
      name: 'email_webhook_events_provider_event_unique',
      columns: ['provider', 'event_id'],
      unique: true,
    },
  ],

  // An infrastructure table: rows are written by the system, not on behalf of a
  // caller, so no row has a per-caller owner to scope by. Writes are gated by
  // `middleware` instead. Declared rather than left silent (stacksjs/stacks#2375).
  ownership: false,

  traits: {
    useTimestamps: true,
    useApi: {
      uri: 'email-webhook-events',
      routes: ['index', 'show', 'destroy'],
      // Admins only. The rows name other people (addresses, IPs), and
      // provider webhook events are the audit trail for what the provider told us,
      // so `auth` alone let any signed-in caller do it (stacksjs/stacks#2412).
      middleware: ['auth', 'role:admin'],
    },
  },

  attributes: {
    provider: {
      required: true,
      fillable: true,
      validation: {
        rule: schema.enum(['mailgun', 'postmark', 'ses', 'sendgrid', 'postshiba', 'commshq']) as InferredEnumValidator<'mailgun' | 'postmark' | 'ses' | 'sendgrid' | 'postshiba' | 'commshq'>,
      },
    },
    eventId: {
      required: true,
      hidden: true,
      validation: {
        rule: schema.string().required().max(512) as StringValidatorType,
      },
    },
    processedAt: {
      required: true,
      validation: {
        rule: schema.timestamp().required() as TimestampValidatorType,
      },
    },
  },

  dashboard: { enabled: false },
} as const

const EmailWebhookEventModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default EmailWebhookEventModel

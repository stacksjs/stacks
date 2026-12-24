import type { StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, NumberValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'NotificationDelivery',
  table: 'notification_deliveries',
  primaryKey: 'id',
  autoIncrement: true,

  traits: {
    gdpr: { subject: 'user_id', erasure: 'delete', basis: 'contract', purpose: 'Notification delivery log' },
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'channel', 'recipient', 'subject', 'status', 'sentAt'],
      searchable: ['recipient', 'subject', 'body', 'error'],
      sortable: ['channel', 'recipient', 'status', 'sentAt', 'createdAt'],
      filterable: ['channel', 'status'],
    },
    useApi: {
      uri: 'notification-deliveries',
      routes: ['index', 'show', 'destroy'],
      middleware: ['auth'],
    },
  },

  // Cascade, as the framework's own key repair has always made it
  // (ensureNotificationForeignKeys): a user's delivery log goes with the user.
  belongsTo: [{ model: 'User', onDelete: 'cascade' }],

  attributes: {
    userId: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.number() as NumberValidatorType,
      },
    },

    channel: {
      type: 'string',
      required: true,
      fillable: true,
      validation: {
        rule: schema.enum(['email', 'sms', 'chat', 'database', 'push', 'broadcast']) as InferredEnumValidator<'email' | 'sms' | 'chat' | 'database' | 'push' | 'broadcast'>,
      },
    },

    recipient: {
      personal: true,
      required: true,
      fillable: true,
      validation: {
        rule: schema.string().max(1000) as StringValidatorType,
      },
    },

    subject: {
      personal: true,
      required: false,
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
    },

    body: {
      personal: true,
      required: true,
      fillable: true,
      validation: {
        rule: schema.string().max(10000) as StringValidatorType,
      },
    },

    status: {
      type: 'string',
      required: true,
      fillable: true,
      default: 'pending',
      validation: {
        rule: schema.enum(['pending', 'sent', 'delivered', 'failed']) as InferredEnumValidator<'pending' | 'sent' | 'delivered' | 'failed'>,
      },
    },

    error: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.string().max(5000) as StringValidatorType,
      },
    },

    metadata: {
      type: 'text',
      required: false,
      fillable: true,
      validation: {
        rule: schema.string() as StringValidatorType,
      },
    },

    sentAt: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
    },
  },

  dashboard: {
    columns: ['recipient', 'channel', 'subject', 'status', 'sentAt'],
    // Only a failed email or text message can be sent again: the action
    // refuses the rest, so they are not offered it.
    actions: [
      {
        name: 'retry',
        label: 'Send again',
        action: 'Actions/Dashboard/Notifications/NotificationDeliveryRetryAction',
        icon: 'i-hugeicons-mail-send-01',
        confirm: 'The same message is sent to the same recipient again.',
        when: { status: 'failed', channel: ['email', 'sms'] },
      },
    ],
  },
} as const

const NotificationDeliveryModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default NotificationDeliveryModel

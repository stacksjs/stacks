import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, JsonValidatorType, NumberValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'CampaignSend',
  table: 'campaign_sends',
  primaryKey: 'id',
  autoIncrement: true,
  belongsTo: ['Team', 'Campaign', 'Subscriber', 'EmailList', 'CampaignVariant'],

  indexes: [
    {
      name: 'campaign_sends_idempotency_unique',
      columns: ['idempotency_key'],
      unique: true,
    },
  ],

  traits: {
    // So a fresh seed fills its dashboard page (stacksjs/stacks#3000).
    useSeeder: { count: 20 },
    gdpr: { subject: { via: 'Subscriber' }, erasure: 'anonymize', basis: 'legitimate_interests', purpose: 'Campaign delivery statistics' },
    useUuid: true,
    useTimestamps: true,
    useApi: {
      uri: 'campaign-sends',
      routes: ['index', 'show'],
      // Per-recipient send records carry email + delivery status. Treat
      // as PII and require auth on all read paths. The transactional
      // owner-only views in the dashboard are gated separately.
      middleware: ['auth', 'team'],
    },
  },

  attributes: {
    campaignId: {
      required: true,
      fillable: true,
      validation: {
        rule: schema.number() as NumberValidatorType,
      },
    },

    subscriberId: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.number() as NumberValidatorType,
      },
    },

    emailListId: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.number() as NumberValidatorType,
      },
    },

    status: {
      required: true,
      fillable: true,
      default: 'queued',
      validation: {
        rule: schema.enum([
          'queued', 'deferred', 'sending', 'sent', 'delivered', 'failed',
          'undelivered', 'bounced', 'complained', 'suppressed', 'cancelled',
        ]) as InferredEnumValidator<'queued' | 'deferred' | 'sending' | 'sent' | 'delivered' | 'failed' | 'undelivered' | 'bounced' | 'complained' | 'suppressed' | 'cancelled'>,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['sent', 'sent', 'sent', 'queued', 'failed', 'bounced']),
    },

    channel: {
      required: true,
      fillable: true,
      default: 'email',
      validation: {
        rule: schema.enum(['email', 'sms', 'push']) as InferredEnumValidator<'email' | 'sms' | 'push'>,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['email', 'sms']),
    },

    recipient: {
      personal: true,
      required: true,
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.internet.email(),
    },

    idempotencyKey: {
      required: true,
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.string.uuid(),
    },

    providerMessageId: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.string.uuid(),
    },

    error: {
      required: false,
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      factory: (): null => null,
    },

    sentAt: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
      factory: (faker: Faker): string => faker.date.recent({ days: 7 }).toISOString().slice(0, 19).replace('T', ' '),
    },

    openedAt: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
      factory: (): null => null,
    },

    clickedAt: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
      factory: (): null => null,
    },

    deliveredAt: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
      factory: (): null => null,
    },

    failedAt: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
      factory: (): null => null,
    },

    segments: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.number().min(1) as NumberValidatorType,
      },
      factory: (): number => 1,
    },

    cost: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (): number => 0,
    },

    metadata: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.json() as JsonValidatorType,
      },
      factory: (): string => JSON.stringify({}),
    },
  },

  dashboard: {
    columns: ['recipient', 'campaign', 'channel', 'status', 'sentAt', 'openedAt'],
  },
} as const

const CampaignSendModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default CampaignSendModel

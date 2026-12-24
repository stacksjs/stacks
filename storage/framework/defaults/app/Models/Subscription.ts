import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { NumberValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'Subscription', // defaults to the sanitized file name
  table: 'subscriptions', // defaults to the lowercase, plural name of the model name (or the name of the model file)
  primaryKey: 'id', // defaults to `id`
  autoIncrement: true, // defaults to true
  belongsTo: ['User'],
  traits: {
    // So a fresh seed fills its dashboard page (stacksjs/stacks#3000).
    useSeeder: { count: 10 },
    gdpr: { erasure: 'keep', basis: 'legal_obligation', purpose: 'Billing records' },
    useUuid: true,
  },
  attributes: {
    type: {
      fillable: true,
      validation: {
        rule: schema.string().required().max(512) as StringValidatorType,
        message: {
          string: 'type must be a string',
          required: 'type is required',
          max: 'type must have a maximum of 512 characters',
        },
      },
      factory: (faker: Faker): string => faker.lorem.lines(1),
    },

    plan: {
      fillable: true,
      validation: {
        rule: schema.string().max(100) as StringValidatorType,
        message: {
          string: 'plan must be a string',
          required: 'plan is required',
          max: 'plan must have a maximum of 100 characters',
        },
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['free', 'starter', 'pro', 'enterprise']),
    },

    providerId: {
      unique: true,
      fillable: true,
      validation: {
        rule: schema.string().required().max(255) as StringValidatorType,
        message: {
          string: 'provider_id must be a string',
          required: 'provider_id is required',
          max: 'provider_id must have a maximum of 512 characters',
        },
      },
      factory: (faker: Faker): string => faker.string.alphanumeric(10),
    },

    providerStatus: {
      fillable: true,
      validation: {
        rule: schema.string().required() as StringValidatorType,
        message: {
          string: 'provider_status must be a string',
          required: 'provider_status is required',
        },
      },
      factory: (faker: Faker): string => faker.string.alpha(10),
    },
    unitPrice: {
      fillable: true,
      validation: {
        rule: schema.number().required() as NumberValidatorType,
        message: {
          number: 'unit_price must be a number',
          required: 'unit_price is required',
        },
      },
      factory: (faker: Faker): number => faker.number.int({ min: 1000, max: 10000 }),
    },

    providerType: {
      fillable: true,
      validation: {
        rule: schema.string().max(255).required() as StringValidatorType,
        message: {
          string: 'provider_type must be a string',
          required: 'provider_type is required',
        },
      },
      factory: (faker: Faker): string => faker.string.alpha(10),
    },

    providerPriceId: {
      fillable: true,
      validation: {
        rule: schema.string() as StringValidatorType,
        message: {
          string: 'provider_price_id must be a string',
        },
      },
      factory: (faker: Faker): string => faker.commerce.price(),
    },

    quantity: {
      fillable: true,
      validation: {
        rule: schema.number() as NumberValidatorType,
        message: {
          number: 'quantity must be a number',
        },
      },
      factory: (faker: Faker): number => faker.number.int(100),
    },

    trialEndsAt: {
      fillable: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
        message: {
          timestamp: 'trial_ends_at must be a valid timestamp',
        },
      },
      factory: (faker: Faker): string => {
        const date = faker.date.future()
        return date.toISOString().slice(0, 19).replace('T', ' ')
      },
    },

    endsAt: {
      fillable: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
        message: {
          timestamp: 'ends_at must be a valid timestamp',
        },
      },
      factory: (faker: Faker): string => {
        const date = faker.date.future()
        return date.toISOString().slice(0, 19).replace('T', ' ')
      },
    },

    lastUsedAt: {
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
        message: {
          timestamp: 'last_used_at must be a valid timestamp',
        },
      },
      fillable: true,
      factory: (faker: Faker): string => {
        const date = faker.date.recent()
        return date.toISOString().slice(0, 19).replace('T', ' ')
      },
    },

    /**
     * What the subscription entitles, when that is not the user who pays: a
     * team, a project (stacksjs/stacks#3561). Unset is the user in `user_id`.
     */
    ownerType: {
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
    },

    ownerId: {
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
    },
  },

  dashboard: {
    columns: ['plan', 'type', 'providerStatus', 'quantity', 'user', 'endsAt'],
  },
} as const

const SubscriptionModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default SubscriptionModel

import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { collect } from '@stacksjs/collections'

import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'PaymentTransaction', // defaults to the sanitized file name
  table: 'payment_transactions', // defaults to the lowercase, plural name of the model name (or the name of the model file)
  primaryKey: 'id', // defaults to `id`
  autoIncrement: true, // defaults to true
  belongsTo: ['User', 'PaymentMethod'],
  traits: {
    gdpr: { erasure: 'keep', basis: 'legal_obligation', purpose: 'Billing records' },
    useUuid: true,
    useSeeder: {
      count: 5,
    },
  },
  attributes: {
    name: {
      fillable: true,
      validation: {
        rule: schema.string().required().max(255) as StringValidatorType,
        message: {
          string: 'name must be a string',
          required: 'name is required',
          max: 'name must have a maximum of 255 characters',
        },
      },
      factory: (): string => 'Dashboard Subscription',
    },

    description: {
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
        message: {
          string: 'description must be a string',
        },
      },
      factory: (faker: Faker): string => faker.lorem.lines(2),
    },

    amount: {
      fillable: true,
      validation: {
        rule: schema.number().required() as NumberValidatorType,
        message: {
          number: 'amount must be a number',
          required: 'amount is required',
        },
      },
      factory: (faker: Faker): number => faker.number.int({ min: 1000, max: 10000 }),
    },

    type: {
      fillable: true,
      validation: {
        rule: schema.string().required().max(50) as StringValidatorType,
        message: {
          string: 'type must be a string',
          max: 'type must have a maximum of 512 characters',
        },
      },
      factory: (): string | undefined => collect(['one-time', 'subscription']).random().first(),
    },
    providerId: {
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
        message: {
          string: 'provider_id must be a number',
          required: 'provider_id is required',
        },
      },
      factory: (faker: Faker): string => faker.string.alphanumeric(10),
    },
  },
} as const

const PaymentTransactionModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default PaymentTransactionModel

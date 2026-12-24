import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { BooleanValidatorType, NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { collect } from '@stacksjs/collections'

import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'PaymentMethod', // defaults to the sanitized file name
  table: 'payment_methods', // defaults to the lowercase, plural name of the model name (or the name of the model file)
  primaryKey: 'id', // defaults to `id`
  autoIncrement: true, // defaults to true
  belongsTo: ['User'],
  hasMany: ['PaymentTransaction'],
  traits: {
    gdpr: { erasure: 'anonymize', basis: 'contract', purpose: 'Saved payment methods' },
    useSeeder: {
      count: 5,
    },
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
      factory: (): string => 'card',
    },

    lastFour: {
      personal: true,
      fillable: true,
      validation: {
        rule: schema.number().required() as NumberValidatorType,
        message: {
          number: 'last_four must be a number',
          required: 'last_four is required',
        },
      },
      factory: (faker: Faker): string => faker.string.numeric(4),
    },

    brand: {
      personal: true,
      fillable: true,
      validation: {
        rule: schema.string().required().max(50) as StringValidatorType,
        message: {
          string: 'brand must be a string',
          required: 'brand is required',
        },
      },
      factory: (): string | undefined => collect(['visa', 'mastercard', 'amex', 'jcb']).random().first(),
    },

    expMonth: {
      personal: true,
      fillable: true,
      validation: {
        rule: schema.number().required() as NumberValidatorType,
        message: {
          number: 'exp_month must be a number',
          required: 'exp_month is required',
        },
      },
      factory: (faker: Faker): number => faker.number.int({ min: 1, max: 12 }),
    },

    expYear: {
      personal: true,
      fillable: true,
      validation: {
        rule: schema.number().required() as NumberValidatorType,
        message: {
          number: 'exp_year must be a number',
          required: 'exp_year is required',
        },
      },
      factory: (faker: Faker): number => faker.number.int({ min: 2024, max: 2050 }),
    },
    isDefault: {
      fillable: true,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
      },
    },
    providerId: {
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
        message: {
          string: 'provider_id must be a string',
          required: 'provider_id is required',
        },
      },
      factory: (faker: Faker): string => faker.string.alphanumeric(10),
    },
  },
} as const

const PaymentMethodModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default PaymentMethodModel

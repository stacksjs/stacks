import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'PaymentProduct', // defaults to the sanitized file name
  table: 'payment_products', // defaults to the lowercase, plural name of the model name (or the name of the model file)
  primaryKey: 'id', // defaults to `id`
  autoIncrement: true, // defaults to true
  traits: {
    useSeeder: {
      count: 10,
    },
    useUuid: true,
  },
  attributes: {
    name: {
      fillable: true,
      validation: {
        rule: schema.string().required().max(512) as StringValidatorType,
        message: {
          string: 'type must be a string',
          required: 'type is required',
          max: 'type must have a maximum of 512 characters',
        },
      },
      factory: (faker: Faker): string => faker.food.dish(),
    },

    description: {
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
        message: {
          string: 'description must be a string',
          required: 'description is required',
        },
      },
      factory: (faker: Faker): string => faker.lorem.lines(3),
    },
    key: {
      fillable: true,
      validation: {
        rule: schema.string().required() as StringValidatorType,
        message: {
          string: 'key must be a string',
          required: 'key is required',
        },
      },
      factory: (faker: Faker): string => faker.string.alphanumeric(5),
    },

    unitPrice: {
      fillable: true,
      validation: {
        rule: schema.number().required() as NumberValidatorType,
        message: {
          number: 'unit_price must be a number',
          required: 'expires is required',
        },
      },
      factory: (faker: Faker): number => faker.number.int({ min: 1000, max: 10000 }),
    },
    status: {
      fillable: true,
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.lorem.lines(1),
    },
    image: {
      fillable: true,
      validation: {
        rule: schema.string() as StringValidatorType,
        message: {
          string: 'image must be a string',
        },
      },
      factory: (faker: Faker): string => faker.image.url(),
    },
    providerId: {
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
        message: {
          string: 'provider_id must be a string',
        },
      },
      factory: (faker: Faker): string => faker.string.alphanumeric(10),
    },
  },
} as const

const PaymentProductModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default PaymentProductModel

import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'OrderItem',
  table: 'order_items',
  primaryKey: 'id',
  autoIncrement: true,

  traits: {
    gdpr: { subject: { via: 'Order' }, erasure: 'anonymize', basis: 'legal_obligation', purpose: 'Order lines, kept for tax and accounting' },
    useTimestamps: true,
  },

  belongsTo: ['Order', 'Product'],

  attributes: {
    quantity: {
      default: 1,
      order: 3,
      fillable: true,
      validation: {
        rule: schema.number().required().min(1) as NumberValidatorType,
        message: {
          min: 'Quantity must be at least 1',
        },
      },
      factory: (faker: Faker): number => faker.number.int({ min: 1, max: 5 }),
    },

    price: {
      order: 4,
      fillable: true,
      validation: {
        rule: schema.number().required().min(0) as NumberValidatorType,
        message: {
          min: 'Price cannot be negative',
        },
      },
      // Integer minor units, in the same range as Product.price.
      factory: (faker: Faker): number => faker.number.int({ min: 100, max: 10000 }),
    },

    special_instructions: {
      personal: true,
      order: 5,
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.lorem.sentence(),
    },
  },
} as const

const OrderItemModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default OrderItemModel

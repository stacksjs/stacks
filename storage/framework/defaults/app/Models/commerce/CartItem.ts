import type { Faker, ModelOwnership, StacksModelStatic } from '@stacksjs/orm'
import type { DoubleValidatorType, NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel, parentOwnership } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'CartItem',
  table: 'cart_items',
  primaryKey: 'id',
  autoIncrement: true,

  // No owner of its own: these rows are owned by whoever owns the cart's customer
  // (stacksjs/stacks#2375). Resolved through the parent so it follows any change
  // to how Cart decides ownership.
  ownership: parentOwnership('Cart', 'cart_id') as ModelOwnership,

  traits: {
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'cartId', 'productName', 'productSku', 'quantity', 'unitPrice', 'totalPrice'],
      searchable: ['id', 'cartId', 'productName', 'productSku'],
      sortable: ['createdAt', 'updatedAt', 'quantity', 'unitPrice'],
      filterable: ['cartId', 'productSku'],
    },

    useSeeder: {
      count: 50,
    },

    useApi: {
      uri: 'cart-items',
      middleware: ['auth'],
    },

    observe: true,
  },

  belongsTo: ['Cart'],

  attributes: {
    quantity: {
      order: 1,
      fillable: true,
      validation: {
        rule: schema.number().required().min(1) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 1, max: 10 }),
    },

    unitPrice: {
      order: 2,
      fillable: true,
      validation: {
        rule: schema.number().required().min(0) as NumberValidatorType,
      },
      // Integer minor units, in the same range as Product.price.
      factory: (faker: Faker): number => faker.number.int({ min: 100, max: 10000 }),
    },

    totalPrice: {
      order: 3,
      fillable: true,
      validation: {
        rule: schema.number().required().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 100, max: 50000 }),
    },

    taxRate: {
      order: 4,
      fillable: true,
      validation: {
        rule: schema.double().min(0).max(100) as DoubleValidatorType,
      },
      factory: (faker: Faker): number => faker.number.float({ min: 0, max: 20, fractionDigits: 2 }),
    },

    taxAmount: {
      order: 5,
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 1000 }),
    },

    discountPercentage: {
      order: 6,
      fillable: true,
      validation: {
        rule: schema.number().min(0).max(100) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 50 }),
    },

    discountAmount: {
      order: 7,
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      // At most $1.00, so it never exceeds the smallest unit price above.
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 100 }),
    },

    productName: {
      order: 8,
      fillable: true,
      validation: {
        rule: schema.string().required().max(255) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.commerce.productName(),
    },

    productSku: {
      order: 9,
      fillable: true,
      validation: {
        rule: schema.string().max(100) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.string.alphanumeric(10),
    },

    productImage: {
      order: 10,
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.image.url(),
    },

    notes: {
      order: 11,
      fillable: true,
      validation: {
        rule: schema.string().max(500) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.lorem.sentence(),
    },
  },

  dashboard: {
    highlight: true,
  },
} as const

const CartItemModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default CartItemModel

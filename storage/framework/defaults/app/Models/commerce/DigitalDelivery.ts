import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { BooleanValidatorType, InferredEnumValidator, NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'DigitalDelivery',
  table: 'digital_deliveries',
  primaryKey: 'id',
  autoIncrement: true,


  /*
   * A delivery policy, not a delivery. Its columns are `name`,
   * `downloadLimit`, `expiryDays`, `requiresLogin` and `automaticDelivery` -
   * a reusable configuration attached to what is sold, with no customer, order
   * or file on it. #2412 guessed this "almost certainly belongs to an order or
   * a customer"; the attributes say otherwise, so it is declared a catalog
   * record and its writes want an admin gate rather than row scoping.
   */
  ownership: false,

  traits: {
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'name', 'description', 'downloadLimit', 'expiryDays', 'status'],
      searchable: ['name', 'description'],
      sortable: ['name', 'downloadLimit', 'expiryDays', 'status', 'createdAt', 'updatedAt'],
      filterable: ['status'],
    },

    useSeeder: {
      count: 10,
    },

    useApi: {
      uri: 'digital-deliveries',
      // Store settings, not a customer's rows: `auth` alone let any signed-in
      // customer change them.
      middleware: { read: ['auth'], write: ['auth', 'role:admin'] },
    },

    observe: true,
  },

  attributes: {
    name: {
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().required().max(255) as StringValidatorType,
        message: {
          max: 'Name must have a maximum of 255 characters',
        },
      },
      factory: (faker: Faker): string => faker.commerce.productName(),
    },

    description: {
      order: 3,
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string().required() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.commerce.productDescription(),
    },

    downloadLimit: {
      order: 4,
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 1, max: 100 }),
    },

    expiryDays: {
      order: 5,
      fillable: true,
      validation: {
        rule: schema.number().required().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 1, max: 365 }),
    },

    requiresLogin: {
      default: false,
      order: 6,
      fillable: true,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
      },
      factory: (faker: Faker): boolean => faker.datatype.boolean(),
    },

    automaticDelivery: {
      default: false,
      order: 7,
      fillable: true,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
      },
      factory: (faker: Faker): boolean => faker.datatype.boolean(),
    },

    status: {
      default: 'active',
      order: 8,
      fillable: true,
      validation: {
        rule: schema.enum(['active', 'inactive']) as InferredEnumValidator<'active' | 'inactive'>,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['active', 'inactive']),
    },
  },

  dashboard: {
    highlight: true,
  },
} as const

const DigitalDeliveryModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default DigitalDeliveryModel

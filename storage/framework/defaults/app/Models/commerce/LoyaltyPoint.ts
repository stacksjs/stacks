import type { Faker, ModelOwnership, StacksModelStatic } from '@stacksjs/orm'
import type { BooleanValidatorType, NumberValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { customerOwnership, defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'LoyaltyPoint',
  table: 'loyalty_points',
  primaryKey: 'id',
  autoIncrement: true,


  /*
   * Points belong to a customer. The model carried `walletId`, pointing at a
   * `LoyaltyWallet` that was never built, so nothing resolved an owner and the
   * writes stayed denied (stacksjs/stacks#2412). Scoping by customer is the
   * additive half of that issue's second option; `walletId` is left alone
   * because repointing an existing column is a data decision of its own.
   */
  belongsTo: ['Customer'],

  ownership: customerOwnership() as ModelOwnership,

  traits: {
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'walletId', 'points', 'source', 'description', 'expiryDate', 'isUsed'],
      searchable: ['description', 'source', 'sourceReferenceId'],
      sortable: ['createdAt', 'points', 'expiryDate'],
      filterable: ['walletId', 'source', 'isUsed'],
    },

    useSeeder: {
      count: 50,
    },

    useApi: {
      uri: 'loyalty-points',
      middleware: ['auth'],
      routes: ['index', 'show'],
    },

    observe: true,
  },

  attributes: {
    walletId: {
      order: 1,
      fillable: true,
      validation: {
        rule: schema.string().required() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.string.uuid(),
    },

    points: {
      order: 2,
      fillable: true,
      validation: {
        rule: schema.number().required().min(1) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 1, max: 500 }),
    },

    source: {
      order: 3,
      fillable: true,
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['ORDER', 'PROMOTION', 'REFERRAL', 'MANUAL']),
    },

    sourceReferenceId: {
      order: 4,
      fillable: true,
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.string.uuid(),
    },

    description: {
      order: 5,
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement([
        `Points earned from order #${faker.string.alphanumeric(8).toUpperCase()}`,
        `Bonus points from promotion`,
        `Referral bonus for inviting a friend`,
        `Manual adjustment by administrator`,
      ]),
    },

    expiryDate: {
      order: 6,
      fillable: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
      factory: (faker: Faker): string => {
        const date = faker.date.future()
        return date.toISOString().slice(0, 19).replace('T', ' ')
      },
    },

    isUsed: {
      order: 7,
      fillable: true,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
      },
      factory: (faker: Faker): boolean => faker.datatype.boolean({ probability: 0.3 }), // 30% chance of being used
    },
  },

  dashboard: {
    highlight: true,
  },
} as const

const LoyaltyPointModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default LoyaltyPointModel

import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { BooleanValidatorType, NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'LoyaltyReward',
  table: 'loyalty_rewards',
  primaryKey: 'id',
  autoIncrement: true,

  // A reference table: no row here has a per-caller owner, so there is nothing
  // to scope by and writes are an administrative concern gated by `middleware`.
  // Declared rather than left silent so `security.api.rowScoping: 'deny'` can
  // tell "considered" from "nobody thought about it" (stacksjs/stacks#2375).
  ownership: false,

  traits: {
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'name', 'pointsRequired', 'rewardType', 'isActive'],
      searchable: ['name', 'description', 'rewardType'],
      sortable: ['pointsRequired', 'createdAt', 'updatedAt'],
      filterable: ['rewardType', 'isActive'],
    },

    useSeeder: {
      count: 15,
    },

    useApi: {
      // Public catalog: anyone may browse, and only an admin may write. The
      // rows belong to the store, so `auth` alone let any signed-in customer
      // change them. Reads are declared because the trait defaults both sides
      // to `auth` (stacksjs/stacks#2224).
      middleware: { read: [], write: ['auth', 'role:admin'] },
      uri: 'loyalty-rewards',
    },

    observe: true,
  },

  belongsTo: ['Product'],

  attributes: {
    name: {
      order: 1,
      fillable: true,
      validation: {
        rule: schema.string().required() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement([
        `10% discount on your order`,
        `20% discount on your order`,
        `Free product with purchase`,
        `Priority delivery service`,
      ]),
    },

    description: {
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().max(500) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.lorem.paragraph(),
    },

    pointsRequired: {
      order: 3,
      fillable: true,
      validation: {
        rule: schema.number().required().min(1) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 100, max: 5000 }),
    },

    rewardType: {
      order: 4,
      fillable: true,
      validation: {
        rule: schema.string().required() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['DISCOUNT', 'FREE_ITEM', 'PRIORITY_SERVICE']),
    },

    discountPercentage: {
      order: 5,
      fillable: true,
      validation: {
        rule: schema.number().min(0).max(100) as NumberValidatorType,
      },
      factory: (faker: Faker): number | undefined => faker.helpers.maybe(() => faker.number.int({ min: 5, max: 50 }), { probability: 0.6 }),
    },

    freeProductId: {
      order: 6,
      fillable: true,
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      // Stored and shown, never resolved: nothing redeems or joins on it yet,
      // so what it holds is left to the feature that does. No factory, so a
      // seed does not invent one (stacksjs/stacks#3002).
    },

    isActive: {
      order: 7,
      fillable: true,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
      },
      factory: (faker: Faker): boolean => faker.datatype.boolean({ probability: 0.9 }), // 90% active
    },

    expiryDays: {
      order: 8,
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.helpers.arrayElement([7, 14, 30, 60, 90]),
    },

    imageUrl: {
      order: 9,
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.image.url().substring(0, 255),
    },
  },

  dashboard: {
    highlight: true,
    // Prose, asked for in a box with room for it.
    // An address that leads to a picture: shown as one.
    fields: {
      imageUrl: { format: 'image' },
      description: { input: 'longtext' },
    },
  },
} as const

const LoyaltyRewardModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default LoyaltyRewardModel

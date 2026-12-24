import type { Faker, ModelOwnership, StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, NumberValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { customerOwnership, defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'WaitlistRestaurant',
  table: 'waitlist_restaurants',
  primaryKey: 'id',
  autoIncrement: true,
  belongsTo: ['Customer'],
  // Rows belong to the caller's customer record, one hop from the user
  // (stacksjs/stacks#2375). Without this the generated writes are reachable by
  // any authenticated caller for any row.
  ownership: customerOwnership() as ModelOwnership,

  traits: {
    gdpr: { subject: { via: 'Customer' }, erasure: 'delete', basis: 'contract', purpose: 'Restaurant waitlist' },
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'name', 'email', 'phone', 'partySize', 'checkInTime', 'tablePreference', 'status', 'quotedWaitTime', 'actualWaitTime', 'queuePosition'],
      searchable: ['name', 'email', 'phone'],
      sortable: ['name', 'partySize', 'checkInTime', 'createdAt', 'updatedAt', 'status', 'queuePosition'],
      filterable: ['tablePreference', 'status'],
    },

    useSeeder: {
      count: 10,
    },

    useApi: {
      uri: 'waitlist-restaurants',
      routes: ['index', 'store', 'show', 'update', 'destroy'],
      middleware: ['auth'],
    },

    observe: true,
  },

  attributes: {
    name: {
      personal: true,
      order: 1,
      fillable: true,
      validation: {
        rule: schema.string().required().max(255) as StringValidatorType,
        message: {
          max: 'Name must have a maximum of 255 characters',
        },
      },
      factory: (faker: Faker): string => faker.person.fullName(),
    },

    email: {
      personal: true,
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().required().email().max(255) as StringValidatorType,
        message: {
          max: 'Email must have a maximum of 255 characters',
        },
      },
      factory: (faker: Faker): string => faker.internet.email(),
    },

    phone: {
      personal: true,
      order: 3,
      fillable: true,
      validation: {
        rule: schema.string().max(100) as StringValidatorType,
        message: {
          max: 'Phone number must have a maximum of 100 characters',
        },
      },
      factory: (faker: Faker): string => faker.phone.number(),
    },

    partySize: {
      order: 4,
      fillable: true,
      validation: {
        rule: schema.number().required().min(1) as NumberValidatorType,
        message: {
          min: 'Party size must be at least 1',
        },
      },
      factory: (faker: Faker): number => faker.number.int({ min: 1, max: 20 }),
    },

    checkInTime: {
      order: 5,
      fillable: true,
      validation: {
        rule: schema.timestamp().required() as TimestampValidatorType,
      },
      factory: (faker: Faker): string => {
        const date = faker.date.future()
        return date.toISOString().slice(0, 19).replace('T', ' ')
      },
    },

    tablePreference: {
      order: 6,
      fillable: true,
      validation: {
        rule: schema.enum(['indoor', 'bar', 'booth', 'no_preference']).required() as InferredEnumValidator<'indoor' | 'bar' | 'booth' | 'no_preference'>,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['indoor', 'bar', 'booth', 'no_preference']),
    },

    status: {
      default: 'waiting',
      order: 7,
      fillable: true,
      validation: {
        rule: schema.enum(['waiting', 'seated', 'cancelled', 'no_show']).required() as InferredEnumValidator<'waiting' | 'seated' | 'cancelled' | 'no_show'>,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['waiting', 'seated', 'cancelled', 'no_show']),
    },

    quoted_wait_time: {
      order: 8,
      fillable: true,
      validation: {
        rule: schema.number().required().min(0) as NumberValidatorType,
        message: {
          min: 'Quoted wait time must be at least 0 minutes',
        },
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 120 }),
    },

    actual_wait_time: {
      order: 9,
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
        message: {
          min: 'Actual wait time must be at least 0 minutes',
        },
      },
      factory: (faker: Faker): number | undefined => faker.helpers.maybe(() => faker.number.int({ min: 0, max: 180 }), { probability: 0.7 }),
    },

    queue_position: {
      order: 10,
      fillable: true,
      validation: {
        rule: schema.number().min(1) as NumberValidatorType,
        message: {
          min: 'Queue position must be at least 1',
        },
      },
      factory: (faker: Faker): number | undefined => faker.helpers.maybe(() => faker.number.int({ min: 1, max: 50 }), { probability: 0.7 }),
    },

    seatedAt: {
      order: 11,
      fillable: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
      factory: (faker: Faker): string => {
        const date = faker.date.future()
        return date.toISOString().slice(0, 19).replace('T', ' ')
      },
    },

    noShowAt: {
      order: 12,
      fillable: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
      factory: (faker: Faker): string => {
        const date = faker.date.future()
        return date.toISOString().slice(0, 19).replace('T', ' ')
      },
    },

    cancelledAt: {
      order: 13,
      fillable: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
      factory: (faker: Faker): string => {
        const date = faker.date.future()
        return date.toISOString().slice(0, 19).replace('T', ' ')
      },
    },
  },

  dashboard: {
    highlight: true,
  },
} as const

const WaitlistRestaurantModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default WaitlistRestaurantModel

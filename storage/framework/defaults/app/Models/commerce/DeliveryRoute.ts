import type { Faker, ModelOwnership, StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, NumberValidatorType, StringValidatorType, TimestampValidatorType, UnixValidatorType } from '@stacksjs/validation/runtime'
import { defineModel, parentOwnership } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'DeliveryRoute',
  table: 'delivery_routes',
  primaryKey: 'id',
  autoIncrement: true,

  // No owner of its own: these rows are owned by whoever owns the courier, who is a user
  // (stacksjs/stacks#2375). Resolved through the parent so it follows any change
  // to how Courier decides ownership.
  ownership: parentOwnership('Courier', 'courier_id') as ModelOwnership,

  traits: {
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'courier', 'vehicle', 'stops', 'deliveryTime', 'totalDistance', 'lastActive'],
      searchable: ['courier', 'vehicle'],
      sortable: ['stops', 'deliveryTime', 'totalDistance', 'lastActive', 'createdAt', 'updatedAt'],
      filterable: ['courier', 'vehicle'],
    },

    useSeeder: {
      count: 5,
    },

    useApi: {
      uri: 'delivery-routes',
      middleware: ['auth'],
    },

    observe: true,
  },

  belongsTo: ['Courier'],
  hasMany: ['DeliveryStop', 'CourierPing'],

  attributes: {
    courier: {
      order: 1,
      fillable: true,
      validation: {
        rule: schema.string().required().max(255) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.person.fullName(),
    },

    vehicle: {
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().required().max(255) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.vehicle.vehicle(),
    },

    stops: {
      order: 3,
      fillable: true,
      validation: {
        rule: schema.number().required().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 1, max: 20 }),
    },

    deliveryTime: {
      order: 4,
      fillable: true,
      validation: {
        rule: schema.number().required().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 30, max: 480 }), // 30 minutes to 8 hours
    },

    totalDistance: {
      order: 5,
      fillable: true,
      validation: {
        rule: schema.number().required().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 5, max: 200 }), // 5 to 200 miles
    },

    lastActive: {
      order: 6,
      fillable: true,
      validation: {
        rule: schema.unix().required() as UnixValidatorType,
      },
      factory: (faker: Faker): number => faker.date.recent().getTime(),
    },

    /*
     * Route lifecycle. `stops` and `totalDistance` describe a route that has
     * already run; a route being followed right now needs to say so, because
     * that is the difference between a tracking map that draws a moving
     * vehicle and one that draws yesterday's.
     */
    status: {
      order: 7,
      fillable: true,
      default: 'planned',
      validation: {
        rule: schema.enum(['planned', 'active', 'completed', 'cancelled']) as InferredEnumValidator<'planned' | 'active' | 'completed' | 'cancelled'>,
        message: {
          enum: 'Status must be one of: planned, active, completed, cancelled',
        },
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['planned', 'active', 'completed']),
    },

    startedAt: {
      order: 8,
      fillable: true,
      validation: { rule: schema.timestamp() as TimestampValidatorType },
      factory: (): null => null,
    },

    completedAt: {
      order: 9,
      fillable: true,
      validation: { rule: schema.timestamp() as TimestampValidatorType },
      factory: (): null => null,
    },
  },

  dashboard: {
    highlight: true,
  },
} as const

const DeliveryRouteModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default DeliveryRouteModel

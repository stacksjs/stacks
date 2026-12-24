import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { DoubleValidatorType, InferredEnumValidator, NumberValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'Courier',
  table: 'couriers',
  primaryKey: 'id',
  autoIncrement: true,

  belongsTo: ['User'],
  hasMany: ['DeliveryRoute', 'CourierPing'],

  traits: {
    gdpr: { erasure: 'anonymize', basis: 'contract', purpose: 'Courier profile and live position for deliveries' },
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'name', 'phone', 'vehicleNumber', 'license', 'status'],
      searchable: ['name', 'phone', 'vehicleNumber', 'license'],
      sortable: ['name', 'status', 'createdAt', 'updatedAt'],
      filterable: ['status'],
    },

    useSeeder: {
      count: 10,
    },

    useApi: {
      uri: 'couriers',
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

    phone: {
      personal: true,
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().required().max(255) as StringValidatorType,
        message: {
          max: 'Phone number must have a maximum of 255 characters',
        },
      },
      factory: (faker: Faker): string => faker.phone.number(),
    },

    vehicleNumber: {
      personal: true,
      order: 3,
      fillable: true,
      validation: {
        rule: schema.string().required().max(255) as StringValidatorType,
        message: {
          max: 'Vehicle number must have a maximum of 255 characters',
        },
      },
      factory: (faker: Faker): string => faker.vehicle.vrm(),
    },

    license: {
      personal: true,
      order: 4,
      fillable: true,
      validation: {
        rule: schema.string().required().max(255) as StringValidatorType,
        message: {
          max: 'License number must have a maximum of 255 characters',
        },
      },
      factory: (faker: Faker): string => faker.string.alphanumeric({ length: 10, casing: 'upper' }),
    },

    status: {
      default: 'active',
      order: 5,
      fillable: true,
      validation: {
        rule: schema.enum(['active', 'on_delivery', 'on_break', 'offline']) as InferredEnumValidator<'active' | 'on_delivery' | 'on_break' | 'offline'>,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['active', 'on_delivery', 'on_break']),
    },

    /*
     * Last known position.
     *
     * Denormalised from the `courier_pings` series on purpose: "where is this
     * courier right now" is asked on every map frame and by every tracking
     * page, and answering it with a MAX(recorded_at) subquery over a table
     * that grows by a row every few seconds is the wrong shape. The series is
     * the history; these three columns are the present.
     */
    latitude: {
      personal: true,
      order: 6,
      fillable: true,
      validation: {
        rule: schema.double().min(-90).max(90) as DoubleValidatorType,
        message: {
          min: 'Latitude must be between -90 and 90',
          max: 'Latitude must be between -90 and 90',
        },
      },
      factory: (faker: Faker): number => faker.location.latitude(),
    },

    longitude: {
      personal: true,
      order: 7,
      fillable: true,
      validation: {
        rule: schema.double().min(-180).max(180) as DoubleValidatorType,
        message: {
          min: 'Longitude must be between -180 and 180',
          max: 'Longitude must be between -180 and 180',
        },
      },
      factory: (faker: Faker): number => faker.location.longitude(),
    },

    /** Degrees clockwise from true north, so a map can rotate the marker. */
    heading: {
      order: 8,
      fillable: true,
      validation: {
        rule: schema.number().min(0).max(360) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 359 }),
    },

    /** Metres per second, as reported by the device. */
    speed: {
      order: 9,
      fillable: true,
      default: 0,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (): number => 0,
    },

    /*
     * When the last fix landed. A tracking map needs this to say "updated 4
     * seconds ago" and, more importantly, to stop claiming a courier is at a
     * position that is ten minutes stale.
     */
    lastPingAt: {
      order: 10,
      fillable: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
      factory: (): string => new Date().toISOString(),
    },
  },

  dashboard: {
    highlight: true,
  },
} as const

const CourierModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default CourierModel

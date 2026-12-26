import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, NumberValidatorType, StringValidatorType, UnixValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'PrintDevice',
  table: 'print_devices',
  primaryKey: 'id',
  autoIncrement: true,
  hasMany: ['Receipt'],
  // A reference table: no row here has a per-caller owner, so there is nothing
  // to scope by and writes are an administrative concern gated by `middleware`.
  // Declared rather than left silent so `security.api.rowScoping: 'deny'` can
  // tell "considered" from "nobody thought about it" (stacksjs/stacks#2375).
  ownership: false,

  traits: {
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'name', 'macAddress', 'location', 'terminal', 'status', 'lastPing', 'printCount'],
      searchable: ['name', 'macAddress', 'location', 'terminal'],
      sortable: ['lastPing', 'printCount'],
      filterable: ['status'],
    },

    useSeeder: {
      count: 5,
    },

    useApi: {
      uri: 'print-devices',
      // An operations log, about everyone: no caller has rows of their own in it.
      middleware: ['auth', 'role:admin'],
    },

    observe: true,
  },

  attributes: {
    name: {
      order: 1,
      fillable: true,
      validation: {
        rule: schema.string().required().max(100) as StringValidatorType,
        message: {
          max: 'Device name must have a maximum of 100 characters',
        },
      },
      factory: (faker: Faker): string => faker.company.name(),
    },

    macAddress: {
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().required().max(50) as StringValidatorType,
        message: {
          max: 'MAC address must have a maximum of 50 characters',
        },
      },
      factory: (faker: Faker): string => faker.internet.mac(),
    },

    location: {
      order: 3,
      fillable: true,
      validation: {
        rule: schema.string().required().max(100) as StringValidatorType,
        message: {
          max: 'Location must have a maximum of 100 characters',
        },
      },
      factory: (faker: Faker): string => faker.location.streetAddress(),
    },

    terminal: {
      order: 4,
      fillable: true,
      validation: {
        rule: schema.string().required().max(50) as StringValidatorType,
        message: {
          max: 'Terminal must have a maximum of 50 characters',
        },
      },
      factory: (faker: Faker): string => faker.string.alphanumeric(10),
    },

    status: {
      order: 5,
      fillable: true,
      validation: {
        rule: schema.enum(['online', 'offline', 'warning']).required() as InferredEnumValidator<'online' | 'offline' | 'warning'>,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['online', 'offline', 'warning']),
    },

    lastPing: {
      order: 6,
      fillable: true,
      default: 0,
      validation: {
        rule: schema.unix() as UnixValidatorType,
        message: {
          unix: 'Invalid timestamp format',
        },
      },
      factory: (faker: Faker): number => faker.date.recent().getTime(),
    },

    printCount: {
      order: 7,
      fillable: true,
      default: 0,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
        message: {
          min: 'Print count cannot be negative',
        },
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 1000 }),
    },
  },

  dashboard: {
    highlight: true,
  },
} as const

const PrintDeviceModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default PrintDeviceModel

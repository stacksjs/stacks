import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { BooleanValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'Manufacturer',
  table: 'manufacturers',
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
      displayable: ['id', 'manufacturer', 'description', 'country', 'featured'],
      searchable: ['manufacturer', 'description', 'country'],
      sortable: ['manufacturer', 'country', 'createdAt', 'updatedAt'],
      filterable: ['country', 'featured'],
    },

    useSeeder: {
      count: 30,
    },

    useApi: {
      // Public catalog: anyone may browse, and only an admin may write. The
      // rows belong to the store, so `auth` alone let any signed-in customer
      // change them. Reads are declared because the trait defaults both sides
      // to `auth` (stacksjs/stacks#2224).
      middleware: { read: [], write: ['auth', 'role:admin'] },
      uri: 'product-manufacturers',
    },

    observe: true,
  },

  hasMany: ['Product'],

  attributes: {
    manufacturer: {
      unique: true,
      order: 1,
      fillable: true,
      validation: {
        rule: schema.string().required().max(100) as StringValidatorType,
        message: {
          max: 'Manufacturer name must have a maximum of 100 characters',
        },
      },
      factory: (faker: Faker): string => `${faker.company.name()} ${faker.string.alphanumeric(6)}`,
    },

    description: {
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().max(2000) as StringValidatorType,
        message: {
          max: 'Description must have a maximum of 2000 characters',
        },
      },
      factory: (faker: Faker): string => `${faker.company.catchPhrase()}. ${faker.company.buzzPhrase()}`,
    },

    country: {
      order: 3,
      fillable: true,
      validation: {
        rule: schema.string().required().max(100) as StringValidatorType,
        message: {
          max: 'Country must have a maximum of 100 characters',
        },
      },
      factory: (faker: Faker): string => faker.location.country(),
    },

    featured: {
      default: false,
      order: 4,
      fillable: true,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
      },
      factory: (faker: Faker): boolean => faker.datatype.boolean({ probability: 0.2 }),
    },
  },

  dashboard: {
    highlight: true,
    // Prose, asked for in a box with room for it.
    fields: {
      description: { input: 'longtext' },
    },
  },
} as const

const ManufacturerModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default ManufacturerModel

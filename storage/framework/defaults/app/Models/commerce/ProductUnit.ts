import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { BooleanValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'ProductUnit',
  table: 'product_units',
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
      displayable: ['id', 'name', 'abbreviation', 'type', 'description', 'isDefault'],
      searchable: ['name', 'abbreviation', 'type', 'description'],
      sortable: ['name', 'type', 'createdAt', 'updatedAt'],
      filterable: ['type', 'isDefault'],
    },

    useSeeder: {
      count: 10,
    },

    useApi: {
      // Public catalog: anyone may browse, and only an admin may write. The
      // rows belong to the store, so `auth` alone let any signed-in customer
      // change them. Reads are declared because the trait defaults both sides
      // to `auth` (stacksjs/stacks#2224).
      middleware: { read: [], write: ['auth', 'role:admin'] },
      uri: 'product-units',
    },

    observe: true,
  },

  belongsTo: ['Product'],

  attributes: {
    name: {
      order: 1,
      fillable: true,
      validation: {
        rule: schema.string().required().max(100) as StringValidatorType,
        message: {
          max: 'Name must have a maximum of 100 characters',
        },
      },
      factory: (faker: Faker): string => {
        const units = ['Piece', 'Kilogram', 'Gram', 'Liter', 'Milliliter', 'Meter', 'Centimeter', 'Box', 'Pack', 'Pair']
        return faker.helpers.arrayElement(units)
      },
    },

    abbreviation: {
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().required().max(10) as StringValidatorType,
        message: {
          max: 'Abbreviation must have a maximum of 10 characters',
        },
      },
      factory: (faker: Faker): string => {
        const abbrs = ['pc', 'kg', 'g', 'L', 'mL', 'm', 'cm', 'box', 'pk', 'pr']
        return faker.helpers.arrayElement(abbrs)
      },
    },

    type: {
      order: 3,
      fillable: true,
      validation: {
        rule: schema.string().required() as StringValidatorType,
        message: {
          string: 'Type must be a string',
        },
      },
      factory: (faker: Faker): string => {
        const types = ['Weight', 'Volume', 'Length', 'Quantity', 'Size']
        return faker.helpers.arrayElement(types)
      },
    },

    description: {
      order: 4,
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
        message: {
          max: 'Description must have a maximum of 255 characters',
        },
      },
      factory: (faker: Faker): string => faker.lorem.sentence(),
    },

    isDefault: {
      default: false,
      order: 5,
      fillable: true,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
        message: {
          boolean: 'Default status must be a boolean',
        },
      },
      factory: (): boolean => false,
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

const ProductUnitModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default ProductUnitModel

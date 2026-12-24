import type { Attributes } from '@stacksjs/types'
import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'Customer',
  table: 'customers',
  primaryKey: 'id',
  autoIncrement: true,

  traits: {
    gdpr: { erasure: 'anonymize', basis: 'contract', purpose: 'Customer record behind orders and payments' },
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'name', 'email', 'phone', 'status'],
      searchable: ['name', 'email', 'phone'],
      sortable: ['name', 'totalSpent', 'lastOrder', 'created_at', 'updated_at'],
      filterable: ['status'],
    },

    useSeeder: {
      count: 20,
    },

    useApi: {
      uri: 'customers',
      middleware: ['auth'],
    },

    observe: true,
  },

  hasMany: ['Order', 'GiftCard', 'Review', 'Payment', 'LicenseKey', 'WaitlistProduct', 'WaitlistRestaurant'],
  belongsTo: ['User'],

  attributes: {
    name: {
      personal: true,
      order: 1,
      fillable: true,
      validation: {
        rule: schema.string().required().min(2).max(255) as StringValidatorType,
        message: {
          min: 'Name must have a minimum of 2 characters',
          max: 'Name must have a maximum of 255 characters',
        },
      },
      factory: (faker: Faker): string => faker.person.fullName(),
    },

    email: {
      personal: true,
      unique: true,
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().required().email() as StringValidatorType,
        message: {
          email: 'Email must be a valid email address',
        },
      },
      factory: (faker: Faker): string => faker.internet.email(),
    },

    phone: {
      personal: true,
      order: 3,
      fillable: true,
      validation: {
        rule: schema.string().max(50) as StringValidatorType,
        message: {
          max: 'Phone number must have a maximum of 50 characters',
        },
      },
      factory: (faker: Faker): string => faker.phone.number(),
    },

    totalSpent: {
      default: 0,
      order: 5,
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
        message: {
          min: 'Total spent cannot be negative',
        },
      },
      // Integer minor units: $0 to $5,000.
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 500000 }),
    },

    lastOrder: {
      order: 6,
      fillable: true,
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      factory: (faker: Faker): string | undefined => faker.date.recent({ days: 60 }).toISOString().split('T')[0],
    },

    status: {
      default: 'Active',
      order: 7,
      fillable: true,
      validation: {
        rule: schema.enum(['Active', 'Inactive']).required() as InferredEnumValidator<'Active' | 'Inactive'>,
        message: {
          enum: 'Status must be either Active or Inactive',
        },
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['Active', 'Inactive']),
    },

    avatar: {
      personal: true,
      order: 8,
      fillable: true,
      validation: {
        rule: schema.string().required().url() as StringValidatorType,
        message: {
          url: 'Avatar must be a valid URL',
        },
      },
      factory: (faker: Faker): string => faker.image.avatar(),
    },
  },

  get: {
    fullContactInfo: (attributes: Attributes): string => {
      return `${attributes.name} (${attributes.email}, ${attributes.phone})`
    },
  },

  dashboard: {
    highlight: true,
    // Chosen as a file. Its address is what is stored, as before.
    fields: {
      avatar: { input: 'upload', accept: 'image/*' },
    },
  },
} as const

const CustomerModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default CustomerModel

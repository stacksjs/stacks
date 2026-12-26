import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { BooleanValidatorType, InferredEnumValidator, NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'EmailList',
  table: 'email_lists',
  primaryKey: 'id',
  autoIncrement: true,
  hasMany: ['EmailListSubscriber', 'Campaign', 'CampaignSend'],

  // A reference table: no row here has a per-caller owner, so there is nothing
  // to scope by and writes are an administrative concern gated by `middleware`.
  // Declared rather than left silent so `security.api.rowScoping: 'deny'` can
  // tell "considered" from "nobody thought about it" (stacksjs/stacks#2375).
  ownership: false,

  traits: {
    useUuid: true,
    useTimestamps: true,
    useSeeder: {
      count: 8,
    },
    useApi: {
      uri: 'email-lists',
      routes: ['index', 'store', 'show', 'update', 'destroy'],
      // List settings, not a person's rows: `auth` alone let any signed-in
      // person change them.
      middleware: { read: ['auth'], write: ['auth', 'role:admin'] },
    },
    useSearch: {
      displayable: ['id', 'name', 'slug', 'description', 'status', 'subscriberCount', 'activeCount'],
      searchable: ['name', 'slug', 'description'],
      sortable: ['name', 'status', 'subscriberCount', 'createdAt', 'updatedAt'],
      filterable: ['status', 'isPublic', 'doubleOptIn'],
    },
    observe: true,
  },

  attributes: {
    name: {
      required: true,
      fillable: true,
      validation: {
        rule: schema.string().min(2).max(100) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement([
        'Newsletter Subscribers', 'VIP Customers', 'Product Updates',
        'Beta Testers', 'Blog Subscribers', 'Marketing List',
        'Enterprise Leads', 'Event Attendees',
      ]),
    },

    slug: {
      unique: true,
      required: false,
      fillable: true,
      validation: {
        rule: schema.string().max(120) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.helpers.slugify(faker.lorem.words(2)).toLowerCase(),
    },

    description: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.string().max(500) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.lorem.sentence(),
    },

    subscriberCount: {
      required: false,
      fillable: true,
      default: 0,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 100, max: 25000 }),
    },

    activeCount: {
      required: false,
      fillable: true,
      default: 0,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 50, max: 20000 }),
    },

    unsubscribedCount: {
      required: false,
      fillable: true,
      default: 0,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 500 }),
    },

    bouncedCount: {
      required: false,
      fillable: true,
      default: 0,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 100 }),
    },

    status: {
      required: true,
      fillable: true,
      default: 'active',
      validation: {
        rule: schema.enum(['active', 'inactive', 'archived']) as InferredEnumValidator<'active' | 'inactive' | 'archived'>,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['active', 'active', 'active', 'inactive']),
    },

    // Yes or no, and declared as one: a switch in a form, `true` or `false`
    // in a query. Declared as a number, the form asked for 0 or 1.
    isPublic: {
      required: false,
      fillable: true,
      default: true,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
      },
      factory: (faker: Faker): boolean => faker.datatype.boolean(),
    },

    doubleOptIn: {
      required: false,
      fillable: true,
      default: true,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
      },
      factory: (): boolean => true,
    },
  },

  dashboard: {
    columns: ['name', 'status', 'subscriberCount', 'activeCount', 'isPublic', 'createdAt'],
    // Prose, asked for in a box with room for it.
    fields: {
      description: { input: 'longtext' },
    },
  },
} as const

const EmailListModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default EmailListModel

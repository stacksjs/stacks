import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'Release',
  table: 'releases',
  primaryKey: 'id',
  autoIncrement: true,

  traits: {
    // So a fresh seed fills its dashboard page (stacksjs/stacks#3000).
    useSeeder: { count: 5 },
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'version', 'type', 'status', 'createdAt'],
      searchable: ['version', 'type', 'notes'],
      sortable: ['createdAt', 'version'],
      filterable: ['type', 'status'],
    },

    useApi: {
      // Public catalog: anyone may browse, only authenticated callers may
      // write. Declared explicitly because the trait now defaults BOTH sides to
      // `auth` — an undeclared read route is how a customer list leaks
      // (stacksjs/stacks#2224). Behaviour here is unchanged.
      middleware: { read: [], write: ['auth'] },
      uri: 'releases',
      routes: ['index', 'show'],
    },
  },

  attributes: {
    version: {
      order: 1,
      fillable: true,
      validation: {
        rule: schema.string().required().max(50) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.system.semver(),
    },

    type: {
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().required() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['major', 'minor', 'patch']),
    },

    status: {
      order: 3,
      fillable: true,
      validation: {
        rule: schema.string().required() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['published', 'draft', 'scheduled']),
    },

    notes: {
      order: 4,
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.lorem.paragraph(),
    },

    downloads: {
      order: 5,
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 50000 }),
    },

    author: {
      order: 6,
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.person.fullName(),
    },
  },

  dashboard: {
    columns: ['version', 'type', 'status', 'downloads', 'author', 'createdAt'],
    highlight: true,
  },
} as const

const ReleaseModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default ReleaseModel

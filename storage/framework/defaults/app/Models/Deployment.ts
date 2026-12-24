import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'Deployment',
  table: 'deployments',
  primaryKey: 'id',
  autoIncrement: true,

  traits: {
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'commitHash', 'branch', 'status', 'duration', 'createdAt'],
      searchable: ['commitHash', 'branch', 'status', 'author'],
      sortable: ['createdAt', 'updatedAt', 'duration'],
      filterable: ['status', 'branch', 'environment'],
    },

    useSeeder: {
      count: 10,
    },

    useApi: {
      uri: 'deployments',
      routes: ['index', 'show'],
      middleware: ['auth', 'role:admin'],
    },
  },

  attributes: {
    commitHash: {
      order: 1,
      fillable: true,
      validation: {
        rule: schema.string().required().min(7).max(40) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.git.commitSha().substring(0, 7),
    },

    commitMessage: {
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().max(500) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.git.commitMessage(),
    },

    branch: {
      order: 3,
      fillable: true,
      validation: {
        rule: schema.string().required().max(255) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['main', 'develop', 'staging', 'feature/auth', 'feature/api', 'fix/hotfix']),
    },

    status: {
      order: 4,
      fillable: true,
      validation: {
        rule: schema.string().required() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['success', 'failed', 'pending', 'running', 'cancelled']),
    },

    environment: {
      order: 5,
      fillable: true,
      validation: {
        rule: schema.string().required() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['production', 'staging', 'development']),
    },

    duration: {
      order: 6,
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 15, max: 120 }),
    },

    author: {
      order: 7,
      fillable: true,
      validation: {
        rule: schema.string().required().max(255) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.person.fullName(),
    },

    url: {
      order: 8,
      fillable: true,
      validation: {
        rule: schema.string().max(500) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.internet.url(),
    },

    errorLog: {
      order: 9,
      fillable: true,
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      factory: (): undefined => undefined,
    },
  },

  dashboard: {
    columns: ['commitMessage', 'branch', 'environment', 'status', 'duration', 'createdAt'],
    // A deploy is timed in seconds, and its address is somewhere to go.
    fields: {
      duration: { format: 'duration', unit: 's' },
      url: { label: 'URL', format: 'link' },
    },
    highlight: true,
  },
} as const

const DeploymentModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default DeploymentModel

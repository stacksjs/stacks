import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, StringValidatorType, UnixValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'Log',
  table: 'logs',
  primaryKey: 'id',
  autoIncrement: true,

  indexes: [
    {
      name: 'logs_timestamp_index',
      columns: ['timestamp'],
    },
    {
      name: 'logs_type_timestamp_index',
      columns: ['type', 'timestamp'],
    },
    {
      name: 'logs_source_timestamp_index',
      columns: ['source', 'timestamp'],
    },
    {
      name: 'logs_project_timestamp_index',
      columns: ['project', 'timestamp'],
    },
  ],

  traits: {
    useTimestamps: true,
    useApi: {
      uri: 'logs',
      routes: ['index', 'show'],
      middleware: ['auth', 'role:admin'],
    },
    useSeeder: {
      count: 50,
    },
    useSearch: {
      displayable: ['id', 'type', 'source', 'message', 'project', 'timestamp'],
      searchable: ['message', 'project', 'file'],
      sortable: ['timestamp', 'type', 'source'],
      filterable: ['type', 'source', 'project'],
    },
  },

  attributes: {
    timestamp: {
      order: 1,
      fillable: true,
      validation: {
        // Milliseconds since the epoch, so a bigint column, as on Websocket.time
        // (stacksjs/stacks#2996).
        rule: schema.unix().required() as UnixValidatorType,
        message: {
          unix: 'Timestamp must be a valid Unix timestamp',
        },
      },
      factory: (faker: Faker): number => faker.date.recent().getTime(),
    },

    type: {
      order: 2,
      fillable: true,
      validation: {
        rule: schema.enum(['warning', 'error', 'info', 'success']).required() as InferredEnumValidator<'warning' | 'error' | 'info' | 'success'>,
        message: {
          enum: 'Type must be one of: warning, error, info, success',
        },
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['warning', 'error', 'info', 'success']),
    },

    source: {
      order: 3,
      fillable: true,
      validation: {
        rule: schema.enum(['file', 'cli', 'system']).required() as InferredEnumValidator<'file' | 'cli' | 'system'>,
        message: {
          enum: 'Source must be one of: file, cli, system',
        },
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['file', 'cli', 'system']),
    },

    message: {
      order: 4,
      fillable: true,
      validation: {
        rule: schema.string().required().min(1).max(1000) as StringValidatorType,
        message: {
          min: 'Message must not be empty',
          max: 'Message must not exceed 1000 characters',
        },
      },
      factory: (faker: Faker): string => faker.lorem.sentence(),
    },

    project: {
      order: 5,
      fillable: true,
      validation: {
        rule: schema.string().min(1).required().max(255) as StringValidatorType,
        message: {
          min: 'Project name must not be empty',
          max: 'Project name must not exceed 255 characters',
        },
      },
      factory: (faker: Faker): string => faker.company.name(),
    },

    stacktrace: {
      order: 6,
      fillable: true,
      validation: {
        rule: schema.string().required().max(5000) as StringValidatorType,
        message: {
          max: 'Stacktrace must not exceed 5000 characters',
        },
      },
      factory: (faker: Faker): string => faker.lorem.paragraphs(2),
    },

    file: {
      order: 7,
      fillable: true,
      validation: {
        rule: schema.string().required().max(255) as StringValidatorType,
        message: {
          max: 'File path must not exceed 255 characters',
        },
      },
      factory: (faker: Faker): string => faker.system.filePath().substring(0, 255),
    },
  },

  dashboard: {
    columns: ['timestamp', 'type', 'source', 'message'],
  },
} as const

const LogModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default LogModel

import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { NumberValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'FailedJob',
  table: 'failed_jobs',
  primaryKey: 'id',
  autoIncrement: true,

  indexes: [
    { name: 'failed_jobs_queue_created_idx', columns: ['queue', 'created_at'] },
  ],

  traits: {
    useUuid: true,
    useTimestamps: true,
  },

  attributes: {
    connection: {
      fillable: true,
      validation: {
        rule: schema.string().required().max(100) as StringValidatorType,
        message: {
          max: 'Connection must have a maximum of 100 characters',
          string: 'Connection must be a string',
        },
      },
      factory: (): string => 'default',
    },

    queue: {
      fillable: true,
      validation: {
        rule: schema.string().required().max(255) as StringValidatorType,
        message: {
          max: 'Queue must have a maximum of 255 characters',
        },
      },
      factory: (): string => 'default',
    },

    // Both `text`: a payload is a serialized job envelope and an exception
    // carries a stack trace, and neither fits the default varchar(255) that
    // Postgres enforces.
    payload: {
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string().required() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.lorem.sentence(),
    },

    exception: {
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string().required() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.lorem.sentence(),
    },

    attempts: {
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
    },

    maxAttempts: {
      fillable: true,
      validation: {
        rule: schema.number().min(1) as NumberValidatorType,
      },
    },

    durationMs: {
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
    },

    failed_at: {
      fillable: true,
      type: 'timestamp',
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
      factory: (): string => '2024-12-23 13:32:19',
    },
  },

  dashboard: {
    columns: ['queue', 'connection', 'exception', 'attempts', 'failedAt'],
    // A failed job can be run again from its row or its page, one or many.
    actions: [
      {
        name: 'retry',
        label: 'Retry',
        action: 'Actions/Dashboard/Jobs/JobRetryAction',
        icon: 'i-hugeicons-refresh',
        confirm: 'It is put back on its queue to run again.',
        on: ['record', 'row', 'bulk'],
      },
    ],
  },
} as const

const FailedJobModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default FailedJobModel

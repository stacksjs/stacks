import type { StacksModelStatic } from '@stacksjs/orm'
import type { NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'Job',
  table: 'jobs',
  primaryKey: 'id',
  autoIncrement: true,

  indexes: [
    { name: 'jobs_queue_reserved_available_idx', columns: ['queue', 'reserved_at', 'available_at'] },
  ],

  traits: {
    useTimestamps: true,
    useSeeder: {
      count: 15,
    },
  },

  attributes: {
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

    payload: {
      fillable: true,
      // `text`, not the default varchar(255): a job's serialized envelope is
      // far longer, and on Postgres every dispatch failed with "value too long
      // for type character varying(255)". SQLite ignores the length, which is
      // how it went unnoticed.
      type: 'text',
      validation: {
        rule: schema.string().required() as StringValidatorType,
      },
      factory: (): string => JSON.stringify({
        jobName: 'ExampleJob',
        payload: {},
        options: { tries: 3 },
        envelopeVersion: 1,
        dispatchedAt: new Date().toISOString(),
      }),
    },

    attempts: {
      fillable: true,
      validation: {
        rule: schema.number() as NumberValidatorType,
        message: {
          number: 'attempts must be a number',
        },
      },
      factory: (): number => 0,
    },

    available_at: {
      fillable: true,
      validation: {
        rule: schema.number() as NumberValidatorType,
      },
      factory: (): number => Math.floor(Date.now() / 1000),
    },
    reserved_at: {
      fillable: true,
      validation: {
        rule: schema.number() as NumberValidatorType,
      },
      factory: (): null => null,
    },
  },

  dashboard: {
    columns: ['queue', 'attempts', 'availableAt', 'reservedAt', 'createdAt'],
  },
} as const

const JobModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default JobModel

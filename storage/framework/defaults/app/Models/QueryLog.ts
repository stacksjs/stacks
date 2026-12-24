import type { StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'QueryLog',
  table: 'query_logs',
  primaryKey: 'id',
  autoIncrement: true,

  indexes: [
    {
      name: 'query_logs_executed_at_index',
      columns: ['executed_at'],
    },
    {
      name: 'query_logs_status_index',
      columns: ['status'],
    },
    {
      name: 'query_logs_duration_index',
      columns: ['duration'],
    },
  ],

  traits: {
    useTimestamps: true,
    useApi: {
      uri: 'query-logs',
      routes: ['index', 'show'],
      middleware: ['auth', 'role:admin'],
    },
  },

  attributes: {
    query: {
      required: true,
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string().required() as StringValidatorType,
      },
    },
    normalized_query: {
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
    },
    duration: {
      fillable: true,
      default: 0,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
    },
    connection: {
      fillable: true,
      default: 'unknown',
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
    },
    status: {
      fillable: true,
      default: 'completed',
      validation: {
        rule: schema.enum(['completed', 'failed', 'slow']) as InferredEnumValidator<'completed' | 'failed' | 'slow'>,
      },
    },
    error: {
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
    },
    executed_at: {
      required: true,
      fillable: true,
      validation: {
        rule: schema.string().required() as StringValidatorType,
      },
    },
    bindings: {
      hidden: true,
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
    },
    trace: {
      hidden: true,
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
    },
    model: {
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
    },
    method: {
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
    },
    file: {
      hidden: true,
      fillable: true,
      validation: {
        rule: schema.string() as StringValidatorType,
      },
    },
    line: {
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
    },
    memory_usage: {
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
    },
    rows_affected: {
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
    },
    transaction_id: {
      fillable: true,
      foreignKey: false,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
    },
    // `text`, all of these: an EXPLAIN plan, the tables a query touched and the
    // suggestions made about it run past the varchar(255) Postgres enforces, and
    // a log row that does not fit is dropped ("value too long for type character
    // varying(255)") - losing exactly the slow queries this table exists for.
    tags: {
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
    },
    affected_tables: {
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
    },
    indexes_used: {
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
    },
    missing_indexes: {
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
    },
    explain_plan: {
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
    },
    optimization_suggestions: {
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
    },
  },

  dashboard: {
    columns: ['query', 'duration', 'status', 'connection', 'model', 'executedAt'],
    // SQL reads as code, and a query is timed in milliseconds.
    fields: {
      query: { format: 'code' },
      duration: { format: 'duration' },
    },
  },
} as const

const QueryLogModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default QueryLogModel

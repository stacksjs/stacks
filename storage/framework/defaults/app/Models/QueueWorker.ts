import type { StacksModelStatic } from '@stacksjs/orm'
import type { IntegerValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

/** Bounded worker telemetry, shared by queue workers and the dashboard process. */
const definition = {
  name: 'QueueWorker',
  table: 'queue_workers',
  primaryKey: 'worker_id',
  autoIncrement: false,
  traits: { useTimestamps: false },
  dashboard: { access: false },
  indexes: [{ name: 'queue_workers_heartbeat_at_index', columns: ['heartbeat_at'] }],
  attributes: {
    worker_id: { required: true, fillable: true, validation: { rule: schema.string().required().max(255) as StringValidatorType } },
    snapshot: { type: 'text', required: true, fillable: true, validation: { rule: schema.string().required() as StringValidatorType } },
    heartbeat_at: { type: 'bigint', required: true, fillable: true, validation: { rule: schema.integer().required() as IntegerValidatorType } },
  },
} as const

const QueueWorkerModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default QueueWorkerModel

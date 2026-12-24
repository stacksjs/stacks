import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, JsonValidatorType, NumberValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'AutomationRun',
  table: 'automation_runs',
  belongsTo: ['Team', 'Automation'],
  traits: {
    useUuid: true,
    useTimestamps: true,
    useApi: { uri: 'automation-runs', routes: ['index', 'show'], middleware: ['auth', 'team'] },
  },
  indexes: [{ name: 'automation_runs_idempotency_unique', columns: ['idempotency_key'], unique: true }],
  attributes: {
    status: { required: true, fillable: true, default: 'queued', validation: { rule: schema.enum(['queued', 'running', 'waiting', 'completed', 'failed', 'cancelled']) as InferredEnumValidator<'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled'> }, factory: (): string => 'queued' },
    currentNodeId: { required: false, fillable: true, validation: { rule: schema.string().max(100) as StringValidatorType }, factory: (): null => null },
    version: { required: true, fillable: true, default: 1, validation: { rule: schema.number().min(1) as NumberValidatorType }, factory: (): number => 1 },
    subjectType: { required: false, fillable: true, validation: { rule: schema.string().max(80) as StringValidatorType }, factory: (): string => 'contact' },
    subjectId: { required: false, fillable: true, validation: { rule: schema.string().max(120) as StringValidatorType }, factory: (): null => null },
    context: { required: true, fillable: true, validation: { rule: schema.json() as JsonValidatorType }, factory: (): string => JSON.stringify({}) },
    idempotencyKey: { required: true, fillable: true, validation: { rule: schema.string().max(255) as StringValidatorType }, factory: (faker: Faker): string => faker.string.uuid() },
    startedAt: { required: false, fillable: true, validation: { rule: schema.timestamp() as TimestampValidatorType }, factory: (): null => null },
    finishedAt: { required: false, fillable: true, validation: { rule: schema.timestamp() as TimestampValidatorType }, factory: (): null => null },
    error: { type: 'text', required: false, fillable: true, validation: { rule: schema.string() as StringValidatorType }, factory: (): null => null },
  },

  dashboard: {
    columns: ['automation', 'status', 'subjectType', 'startedAt', 'finishedAt'],
  },
} as const

const AutomationRunModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default AutomationRunModel

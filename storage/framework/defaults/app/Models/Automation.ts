import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, JsonValidatorType, NumberValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'Automation',
  table: 'automations',
  belongsTo: ['Team'],
  hasMany: ['AutomationRun'],
  traits: {
    useUuid: true,
    useTimestamps: true,
    useApi: { uri: 'automations', routes: ['index', 'store', 'show', 'update', 'destroy'], middleware: ['auth', 'team'] },
    observe: true,
  },
  attributes: {
    name: { required: true, fillable: true, validation: { rule: schema.string().max(255) as StringValidatorType }, factory: (faker: Faker): string => faker.lorem.words(3) },
    status: { required: true, fillable: true, default: 'draft', validation: { rule: schema.enum(['draft', 'active', 'paused', 'archived']) as InferredEnumValidator<'draft' | 'active' | 'paused' | 'archived'> }, factory: (): string => 'draft' },
    version: { required: true, fillable: true, default: 1, validation: { rule: schema.number().min(1) as NumberValidatorType }, factory: (): number => 1 },
    trigger: { required: true, fillable: true, validation: { rule: schema.json() as JsonValidatorType }, factory: (): string => JSON.stringify({ type: 'subscriber_joined' }) },
    graph: { required: true, fillable: true, validation: { rule: schema.json() as JsonValidatorType }, factory: (): string => JSON.stringify({ nodes: [], edges: [] }) },
    publishedAt: { required: false, fillable: true, validation: { rule: schema.timestamp() as TimestampValidatorType }, factory: (): null => null },
  },

  dashboard: {
    columns: ['name', 'status', 'version', 'team', 'publishedAt'],
  },
} as const

const AutomationModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default AutomationModel

import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, JsonValidatorType, NumberValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { usageMeters } from '@stacksjs/payments/usage-meters'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'UsageEvent',
  table: 'usage_events',
  belongsTo: ['Team'],
  traits: {
    useUuid: true,
    useTimestamps: true,
    useApi: { uri: 'usage-events', routes: ['index', 'show'], middleware: ['auth', 'team'] },
  },
  indexes: [
    { name: 'usage_events_idempotency_unique', columns: ['idempotency_key'], unique: true },
    { name: 'usage_events_meter_period', columns: ['team_id', 'meter', 'occurred_at'] },
  ],
  attributes: {
    meter: {
      // A plain column: the names follow config, so a database CHECK frozen
      // at migration time would refuse a meter the app declares later.
      type: 'string',
      required: true,
      fillable: true,
      validation: {
        // `config.saas.meters`, or the five messaging meters plus every meter a
        // plan limits, read when a value is checked (stacksjs/stacks#3581).
        rule: schema.enum(() => usageMeters()) as InferredEnumValidator<string>,
      },
      factory: (): string => 'email_sends',
    },
    quantity: { required: true, fillable: true, default: 1, validation: { rule: schema.number().min(0) as NumberValidatorType }, factory: (): number => 1 },
    idempotencyKey: { required: true, fillable: true, validation: { rule: schema.string().max(255) as StringValidatorType }, factory: (faker: Faker): string => faker.string.uuid() },
    metadata: { required: false, fillable: true, validation: { rule: schema.json() as JsonValidatorType }, factory: (): string => JSON.stringify({}) },
    occurredAt: { required: true, fillable: true, validation: { rule: schema.timestamp() as TimestampValidatorType }, factory: (): string => new Date().toISOString() },
  },

  dashboard: {
    columns: ['meter', 'quantity', 'team', 'occurredAt'],
  },
} as const

const UsageEventModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default UsageEventModel

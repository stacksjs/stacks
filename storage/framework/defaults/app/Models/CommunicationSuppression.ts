import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'CommunicationSuppression',
  table: 'communication_suppressions',
  belongsTo: ['Team'],
  traits: {
    gdpr: { subject: { email: 'recipient' }, erasure: 'keep', basis: 'legal_obligation', purpose: 'Honouring opt-outs, which needs the address it suppresses' },
    useUuid: true,
    useTimestamps: true,
    useApi: { uri: 'communication-suppressions', routes: ['index', 'store', 'show', 'destroy'], middleware: ['auth', 'team'] },
  },
  indexes: [{ name: 'communication_suppressions_unique', columns: ['team_id', 'channel', 'recipient'], unique: true }],
  attributes: {
    recipient: { personal: true, required: true, fillable: true, validation: { rule: schema.string().max(255) as StringValidatorType }, factory: (faker: Faker): string => faker.internet.email() },
    channel: { required: true, fillable: true, validation: { rule: schema.enum(['email', 'sms', 'push']) as InferredEnumValidator<'email' | 'sms' | 'push'> }, factory: (): string => 'email' },
    reason: { required: true, fillable: true, validation: { rule: schema.enum(['unsubscribe', 'bounce', 'complaint', 'carrier', 'manual', 'legal']) as InferredEnumValidator<'unsubscribe' | 'bounce' | 'complaint' | 'carrier' | 'manual' | 'legal'> }, factory: (): string => 'unsubscribe' },
    source: { required: true, fillable: true, validation: { rule: schema.string().max(120) as StringValidatorType }, factory: (): string => 'preference_center' },
    suppressedAt: { required: true, fillable: true, validation: { rule: schema.timestamp() as TimestampValidatorType }, factory: (): string => new Date().toISOString() },
    liftedAt: { required: false, fillable: false, validation: { rule: schema.timestamp() as TimestampValidatorType }, factory: (): null => null },
  },

  dashboard: {
    columns: ['recipient', 'channel', 'reason', 'suppressedAt', 'liftedAt'],
  },
} as const

const CommunicationSuppressionModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default CommunicationSuppressionModel

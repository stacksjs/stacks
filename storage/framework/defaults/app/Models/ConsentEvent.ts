import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, JsonValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'ConsentEvent',
  table: 'consent_events',
  belongsTo: ['Team'],
  traits: {
    gdpr: { subject: { email: 'recipient' }, erasure: 'keep', basis: 'legal_obligation', purpose: 'Proof of consent and its withdrawal (Article 7(1))' },
    useUuid: true,
    useTimestamps: true,
    useApi: { uri: 'consent-events', routes: ['index', 'show'], middleware: ['auth', 'team'] },
  },
  indexes: [
    { name: 'consent_events_idempotency_unique', columns: ['team_id', 'idempotency_key'], unique: true },
    { name: 'consent_events_lookup', columns: ['team_id', 'channel', 'recipient', 'occurred_at'] },
  ],
  attributes: {
    recipient: { personal: true, required: true, fillable: true, validation: { rule: schema.string().max(255) as StringValidatorType }, factory: (faker: Faker): string => faker.internet.email() },
    channel: { required: true, fillable: true, validation: { rule: schema.enum(['email', 'sms', 'push']) as InferredEnumValidator<'email' | 'sms' | 'push'> }, factory: (): string => 'email' },
    action: { required: true, fillable: true, validation: { rule: schema.enum(['requested', 'granted', 'revoked', 'confirmed', 'suppressed']) as InferredEnumValidator<'requested' | 'granted' | 'revoked' | 'confirmed' | 'suppressed'> }, factory: (): string => 'granted' },
    purpose: { required: true, fillable: true, validation: { rule: schema.string().max(120) as StringValidatorType }, factory: (): string => 'marketing' },
    source: { required: true, fillable: true, validation: { rule: schema.string().max(120) as StringValidatorType }, factory: (): string => 'signup_form' },
    jurisdiction: { required: false, fillable: true, validation: { rule: schema.string().max(80) as StringValidatorType }, factory: (): null => null },
    policyVersion: { required: true, fillable: true, validation: { rule: schema.string().max(40) as StringValidatorType }, factory: (): string => '1.0' },
    idempotencyKey: { required: false, fillable: true, validation: { rule: schema.string().max(255) as StringValidatorType }, factory: (faker: Faker): string => faker.string.uuid() },
    proof: { personal: true, required: false, fillable: true, validation: { rule: schema.json() as JsonValidatorType }, factory: (): string => JSON.stringify({}) },
    ipAddress: { personal: true, required: false, fillable: true, validation: { rule: schema.string().max(45) as StringValidatorType }, factory: (faker: Faker): string => faker.internet.ip() },
    occurredAt: { required: true, fillable: true, validation: { rule: schema.timestamp() as TimestampValidatorType }, factory: (): string => new Date().toISOString() },
  },

  dashboard: {
    columns: ['recipient', 'channel', 'action', 'purpose', 'occurredAt'],
  },
} as const

const ConsentEventModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default ConsentEventModel

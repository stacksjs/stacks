import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, JsonValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'SenderDomain',
  table: 'sender_domains',
  belongsTo: ['Team'],
  traits: {
    // So a fresh seed fills its dashboard page (stacksjs/stacks#3000).
    useSeeder: { count: 3 },
    useUuid: true,
    useTimestamps: true,
    useApi: { uri: 'sender-domains', routes: ['index', 'store', 'show', 'update', 'destroy'], middleware: ['auth', 'team'] },
  },
  indexes: [{ name: 'sender_domains_domain_unique', columns: ['domain'], unique: true }],
  attributes: {
    domain: { required: true, fillable: true, validation: { rule: schema.string().max(253) as StringValidatorType }, factory: (faker: Faker): string => faker.internet.domainName() },
    status: { required: true, fillable: true, default: 'pending', validation: { rule: schema.enum(['pending', 'verified', 'failed', 'disabled']) as InferredEnumValidator<'pending' | 'verified' | 'failed' | 'disabled'> }, factory: (): string => 'pending' },
    selector: { required: true, fillable: true, default: 'mail', validation: { rule: schema.string().max(63) as StringValidatorType }, factory: (): string => 'mail' },
    dnsRecords: { required: false, fillable: true, validation: { rule: schema.json() as JsonValidatorType }, factory: (): string => JSON.stringify([]) },
    verifiedAt: { required: false, fillable: true, validation: { rule: schema.timestamp() as TimestampValidatorType }, factory: (): null => null },
    lastCheckedAt: { required: false, fillable: true, validation: { rule: schema.timestamp() as TimestampValidatorType }, factory: (): null => null },
  },

  dashboard: {
    columns: ['domain', 'status', 'team', 'verifiedAt', 'lastCheckedAt'],
  },
} as const

const SenderDomainModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default SenderDomainModel

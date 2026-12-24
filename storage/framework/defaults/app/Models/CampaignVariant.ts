import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { BooleanValidatorType, JsonValidatorType, NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'CampaignVariant',
  table: 'campaign_variants',
  belongsTo: ['Team', 'Campaign'],
  traits: {
    useUuid: true,
    useTimestamps: true,
    useApi: { uri: 'campaign-variants', routes: ['index', 'store', 'show', 'update', 'destroy'], middleware: ['auth', 'team'] },
  },
  indexes: [{ name: 'campaign_variants_name_unique', columns: ['campaign_id', 'name'], unique: true }],
  attributes: {
    name: { required: true, fillable: true, validation: { rule: schema.string().max(80) as StringValidatorType }, factory: (faker: Faker): string => faker.helpers.arrayElement(['Control', 'Variant B']) },
    subject: { required: false, fillable: true, validation: { rule: schema.string().max(255) as StringValidatorType }, factory: (faker: Faker): string => faker.lorem.sentence(6) },
    content: { required: true, fillable: true, validation: { rule: schema.json() as JsonValidatorType }, factory: (): string => JSON.stringify([]) },
    allocation: { required: true, fillable: true, default: 50, validation: { rule: schema.number().min(0).max(100) as NumberValidatorType }, factory: (): number => 50 },
    sentCount: { required: true, fillable: true, default: 0, validation: { rule: schema.number().min(0) as NumberValidatorType }, factory: (): number => 0 },
    openCount: { required: true, fillable: true, default: 0, validation: { rule: schema.number().min(0) as NumberValidatorType }, factory: (): number => 0 },
    clickCount: { required: true, fillable: true, default: 0, validation: { rule: schema.number().min(0) as NumberValidatorType }, factory: (): number => 0 },
    conversionCount: { required: true, fillable: true, default: 0, validation: { rule: schema.number().min(0) as NumberValidatorType }, factory: (): number => 0 },
    isWinner: { required: true, fillable: true, default: false, validation: { rule: schema.boolean() as BooleanValidatorType }, factory: (): boolean => false },
  },

  dashboard: {
    columns: ['name', 'campaign', 'allocation', 'sentCount', 'openCount', 'clickCount', 'isWinner'],
  },
} as const

const CampaignVariantModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default CampaignVariantModel

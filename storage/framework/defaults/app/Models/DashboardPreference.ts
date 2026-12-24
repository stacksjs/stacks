import type { StacksModelStatic } from '@stacksjs/orm'
import type { JsonValidatorType, NumberValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'DashboardPreference',
  table: 'dashboard_preferences',
  dashboard: { access: false },
  belongsTo: [{ model: 'User', onDelete: 'cascade' }],
  traits: {
    gdpr: { subject: 'user_id', erasure: 'delete', basis: 'contract', purpose: 'Dashboard appearance and onboarding preferences' },
  },
  attributes: {
    userId: { required: true, unique: true, validation: { rule: schema.number().integer().min(1) as NumberValidatorType } },
    appearance: { personal: true, validation: { rule: schema.json() as JsonValidatorType } },
    themes: { personal: true, validation: { rule: schema.json() as JsonValidatorType } },
    onboarding: { personal: true, validation: { rule: schema.json() as JsonValidatorType } },
  },
} as const

const DashboardPreferenceModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default DashboardPreferenceModel

import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

export default defineModel({
  name: 'DashboardPreference',
  table: 'dashboard_preferences',
  dashboard: { access: false },
  belongsTo: [{ model: 'User', onDelete: 'cascade' }],
  traits: {
    gdpr: { subject: 'user_id', erasure: 'delete', basis: 'contract', purpose: 'Dashboard appearance and onboarding preferences' },
  },
  attributes: {
    userId: { required: true, unique: true, validation: { rule: schema.number().integer().min(1) } },
    appearance: { personal: true, validation: { rule: schema.json() } },
    themes: { personal: true, validation: { rule: schema.json() } },
    onboarding: { personal: true, validation: { rule: schema.json() } },
  },
} as const)

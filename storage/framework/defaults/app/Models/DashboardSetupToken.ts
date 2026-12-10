import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

export default defineModel({
  name: 'DashboardSetupToken',
  table: 'dashboard_setup_tokens',
  primaryKey: 'id',
  autoIncrement: true,
  traits: { useTimestamps: false },
  dashboard: { access: false, enabled: false },
  attributes: {
    token: {
      hidden: true,
      guarded: true,
      required: true,
      unique: true,
      validation: { rule: schema.string().min(64).max(64) },
    },
    expiresAt: {
      required: true,
      validation: { rule: schema.timestamp() },
    },
  },
} as const)

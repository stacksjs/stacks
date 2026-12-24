import type { StacksModelStatic } from '@stacksjs/orm'
import type { StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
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
      validation: { rule: schema.string().min(64).max(64) as StringValidatorType },
    },
    expiresAt: {
      required: true,
      validation: { rule: schema.timestamp() as TimestampValidatorType },
    },
  },
} as const

const DashboardSetupTokenModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default DashboardSetupTokenModel

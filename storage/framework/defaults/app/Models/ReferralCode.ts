import type { StacksModelStatic } from '@stacksjs/orm'
import type { NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'ReferralCode',
  table: 'referral_codes',
  traits: {
    useTimestamps: true,
    gdpr: { subject: 'user_id', erasure: 'delete', basis: 'contract', purpose: 'Referral codes' },
  },
  attributes: {
    userId: { required: true, unique: true, validation: { rule: schema.number().integer().min(1) as NumberValidatorType } },
    code: { required: true, unique: true, validation: { rule: schema.string().max(24) as StringValidatorType } },
  },
} as const

const ReferralCodeModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default ReferralCodeModel

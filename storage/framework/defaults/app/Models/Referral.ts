import type { StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, NumberValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'Referral',
  table: 'referrals',
  traits: {
    useTimestamps: true,
    gdpr: { subject: ['referrer_id', 'referred_user_id'], erasure: 'keep', basis: 'contract', purpose: 'Referral rewards owed' },
  },
  indexes: [{ name: 'referrals_referrer_status', columns: ['referrer_id', 'status'] }],
  attributes: {
    referrerId: { required: true, validation: { rule: schema.number().integer().min(1) as NumberValidatorType } },
    referredUserId: { required: true, unique: true, validation: { rule: schema.number().integer().min(1) as NumberValidatorType } },
    code: { required: true, validation: { rule: schema.string().max(24) as StringValidatorType } },
    status: { required: true, default: 'registered', validation: { rule: schema.enum(['registered', 'qualified']) as InferredEnumValidator<'registered' | 'qualified'> } },
    qualifiedAt: { nullable: true, validation: { rule: schema.timestamp() as TimestampValidatorType } },
  },

  dashboard: {
    columns: ['code', 'status', 'referrerId', 'referredUserId', 'qualifiedAt'],
  },
} as const

const ReferralModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default ReferralModel

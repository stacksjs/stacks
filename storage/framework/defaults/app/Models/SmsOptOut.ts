import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

/**
 * A phone number that texted STOP. Keyed by NUMBER, not user - the reply
 * comes from a handset, and whoever holds it has spoken for it. Checked by
 * `notify()`'s sms channel on every non-emergency send; written and cleared
 * by `handleInboundSms()` (`@stacksjs/sms`).
 */
const definition = {
  name: 'SmsOptOut',
  table: 'sms_opt_outs',
  primaryKey: 'id',
  autoIncrement: true,


  traits: {
    gdpr: { erasure: 'keep', basis: 'legal_obligation', purpose: 'Honouring SMS STOP replies, keyed by phone number' },
    useTimestamps: true,
  },

  attributes: {
    /** E.164 where derivable (`+13105550199`). */
    phone: {
      personal: true,
      required: true,
      order: 1,
      fillable: true,
      unique: true,
      validation: {
        rule: schema.string().min(7).max(20) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.phone.number(),
    },

    reason: {
      required: false,
      order: 2,
      fillable: true,
      default: 'stop-keyword',
      validation: {
        rule: schema.string().max(64) as StringValidatorType,
      },
      factory: (): string => 'stop-keyword',
    },

    optedOutAt: {
      required: true,
      order: 3,
      fillable: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
      factory: (faker: Faker): string => {
        const date = faker.date.recent()
        return date.toISOString().slice(0, 19).replace('T', ' ')
      },
    },
  },
} as const

const SmsOptOutModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default SmsOptOutModel

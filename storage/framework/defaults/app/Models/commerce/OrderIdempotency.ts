import type { StacksModelStatic } from '@stacksjs/orm'
import type { NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'OrderIdempotency',
  table: 'order_idempotency',
  primaryKey: 'id',
  autoIncrement: true,

  traits: {
    useTimestamps: true,
  },

  dashboard: { enabled: false },

  belongsTo: ['Order'],

  attributes: {
    idempotencyKey: {
      fillable: true,
      unique: true,
      validation: {
        rule: schema.string().required().max(255) as StringValidatorType,
      },
    },
    orderId: {
      required: true,
      fillable: true,
      validation: {
        rule: schema.number().required() as NumberValidatorType,
      },
    },
  },
} as const

const OrderIdempotencyModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default OrderIdempotencyModel

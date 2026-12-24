import type { StacksModelStatic } from '@stacksjs/orm'
import type { BooleanValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'EmailIdempotency',
  table: 'email_idempotency',
  primaryKey: 'id',
  autoIncrement: true,

  // An infrastructure table: rows are written by the system, not on behalf of a
  // caller, so no row has a per-caller owner to scope by. Writes are gated by
  // `middleware` instead. Declared rather than left silent (stacksjs/stacks#2375).
  ownership: false,

  traits: {
    useTimestamps: true,
    useApi: {
      uri: 'email-idempotency',
      routes: ['index', 'show', 'destroy'],
      // Reads stay as they were; writes need an admin.
      // idempotency keys are what stop a retry from sending twice,
      // so `auth` alone let any signed-in caller do it (stacksjs/stacks#2412).
      middleware: { read: ['auth'], write: ['auth', 'role:admin'] },
    },
  },

  attributes: {
    idempotencyKey: {
      required: true,
      hidden: true,
      unique: true,
      validation: {
        rule: schema.string().required().max(255) as StringValidatorType,
      },
    },
    messageId: {
      required: false,
      validation: {
        rule: schema.string().max(512) as StringValidatorType,
      },
    },
    recipient: {
      required: false,
      hidden: true,
      validation: {
        rule: schema.string().max(2000) as StringValidatorType,
      },
    },
    subject: {
      required: false,
      hidden: true,
      validation: {
        rule: schema.string().max(998) as StringValidatorType,
      },
    },
    provider: {
      required: false,
      validation: {
        rule: schema.string().max(100) as StringValidatorType,
      },
    },
    success: {
      required: true,
      default: true,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
      },
    },
  },

  dashboard: { enabled: false },
} as const

const EmailIdempotencyModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default EmailIdempotencyModel

import type { StacksModelStatic } from '@stacksjs/orm'
import type { BooleanValidatorType, InferredEnumValidator, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'MailPreference',
  table: 'mail_preferences',
  primaryKey: 'id',
  autoIncrement: true,

  // An infrastructure table: rows are written by the system, not on behalf of a
  // caller, so no row has a per-caller owner to scope by. Writes are gated by
  // `middleware` instead. Declared rather than left silent (stacksjs/stacks#2375).
  ownership: false,

  traits: {
    useTimestamps: true,
    useApi: {
      uri: 'mail-preferences',
      routes: ['index', 'store', 'show', 'update', 'destroy'],
      middleware: ['auth', 'role:admin'],
    },
  },

  attributes: {
    mailbox: {
      fillable: true,
      required: true,
      unique: true,
      validation: {
        rule: schema.string().email().max(320).required() as StringValidatorType,
      },
    },

    accountName: {
      fillable: true,
      required: true,
      default: 'Stacks',
      validation: {
        rule: schema.string().max(255).required() as StringValidatorType,
      },
    },

    signature: {
      fillable: true,
      required: false,
      validation: {
        rule: schema.string().max(20_000) as StringValidatorType,
      },
    },

    displayDensity: {
      fillable: true,
      required: true,
      default: 'default',
      validation: {
        rule: schema.enum(['comfortable', 'default', 'compact']) as InferredEnumValidator<'comfortable' | 'default' | 'compact'>,
      },
    },

    theme: {
      fillable: true,
      required: true,
      default: 'system',
      validation: {
        rule: schema.enum(['light', 'dark', 'system']) as InferredEnumValidator<'light' | 'dark' | 'system'>,
      },
    },

    language: {
      fillable: true,
      required: true,
      default: 'en',
      validation: {
        rule: schema.enum(['en', 'fr', 'de', 'es', 'ja']) as InferredEnumValidator<'en' | 'fr' | 'de' | 'es' | 'ja'>,
      },
    },

    defaultReplyBehavior: {
      fillable: true,
      required: true,
      default: 'replyAll',
      validation: {
        rule: schema.enum(['reply', 'replyAll']) as InferredEnumValidator<'reply' | 'replyAll'>,
      },
    },

    sendAndArchive: {
      fillable: true,
      required: true,
      default: true,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
      },
    },

    autoAdvance: {
      fillable: true,
      required: true,
      default: 'newer',
      validation: {
        rule: schema.enum(['newer', 'older', 'back']) as InferredEnumValidator<'newer' | 'older' | 'back'>,
      },
    },

    desktopNotifications: {
      fillable: true,
      required: true,
      default: true,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
      },
    },

    notificationSound: {
      fillable: true,
      required: true,
      default: 'default',
      validation: {
        rule: schema.enum(['default', 'subtle', 'none']) as InferredEnumValidator<'default' | 'subtle' | 'none'>,
      },
    },

    notificationPreview: {
      fillable: true,
      required: true,
      default: true,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
      },
    },

    filters: {
      fillable: true,
      required: true,
      default: '[]',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
    },

    blockedSenders: {
      fillable: true,
      required: true,
      default: '[]',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
    },

    labels: {
      fillable: true,
      required: true,
      default: '[]',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
    },

    loadRemoteImages: {
      fillable: true,
      required: true,
      default: false,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
      },
    },

    showExternalContent: {
      fillable: true,
      required: true,
      default: false,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
      },
    },

    vacationEnabled: {
      fillable: true,
      required: true,
      default: false,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
      },
    },

    vacationStartDate: {
      fillable: true,
      required: false,
      validation: {
        rule: schema.string() as StringValidatorType,
      },
    },

    vacationEndDate: {
      fillable: true,
      required: false,
      validation: {
        rule: schema.string() as StringValidatorType,
      },
    },

    vacationSubject: {
      fillable: true,
      required: false,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
    },

    vacationMessage: {
      fillable: true,
      required: false,
      validation: {
        rule: schema.string().max(20_000) as StringValidatorType,
      },
    },
  },

  dashboard: {
    columns: ['mailbox', 'accountName', 'theme', 'language', 'displayDensity'],
    // Prose, asked for in a box with room for it.
    fields: {
      vacationMessage: { input: 'longtext' },
    },
  },
} as const

const MailPreferenceModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default MailPreferenceModel

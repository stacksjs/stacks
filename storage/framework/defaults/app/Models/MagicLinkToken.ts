import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { NumberValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

/**
 * A single-use passwordless sign-in token. `token` stores the SHA-256 of the
 * raw value - deterministic, so consume is one indexed lookup, and with 256
 * bits of entropy in the raw token an offline attack on a fast hash is
 * irrelevant (deliberately NOT the bcrypt-and-scan of password resets).
 *
 * No `useApi`: these rows are written and consumed by the auth flow only.
 */
const definition = {
  name: 'MagicLinkToken',
  table: 'magic_link_tokens',
  primaryKey: 'id',
  autoIncrement: true,


  traits: {
    gdpr: { erasure: 'delete', basis: 'contract', purpose: 'Passwordless sign-in links' },
    useTimestamps: true,
  },

  belongsTo: ['User'],

  attributes: {
    email: {
      personal: true,
      required: true,
      order: 1,
      fillable: true,
      validation: {
        rule: schema.string().email().max(255) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.internet.email(),
    },

    /** SHA-256 hex of the raw token. Never the raw value. */
    token: {
      required: true,
      order: 2,
      hidden: true,
      guarded: true,
      unique: true,
      validation: {
        rule: schema.string().min(64).max(64) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.string.hexadecimal({ length: 64, prefix: '' }).toLowerCase(),
    },

    expiresAt: {
      required: true,
      order: 3,
      fillable: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
      factory: (): string => new Date(Date.now() + 15 * 60_000).toISOString().slice(0, 19).replace('T', ' '),
    },

    consumedAt: {
      required: false,
      order: 4,
      fillable: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
      factory: (): null => null,
    },

    /** Relative path the consumed link lands on. Validated relative-only. */
    redirectTo: {
      required: false,
      order: 5,
      fillable: true,
      validation: {
        rule: schema.string().max(2048) as StringValidatorType,
      },
      factory: (): null => null,
    },

    /** The site whose primary host the link targets, on multi-site apps. */
    siteId: {
      required: false,
      order: 6,
      fillable: true,
      validation: {
        rule: schema.number().min(1) as NumberValidatorType,
      },
      factory: (): null => null,
    },
  },

  dashboard: {
    columns: ['email', 'user', 'expiresAt', 'consumedAt', 'createdAt'],
  },
} as const

const MagicLinkTokenModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default MagicLinkTokenModel

import type { Faker, ModelOwnership, StacksModelStatic } from '@stacksjs/orm'
import type { BooleanValidatorType, InferredEnumValidator, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel, siteOwnership } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

/**
 * A custom domain routed to a Site. Only rows with `verifiedAt` set resolve
 * traffic - verification proves the school controls the DNS before we serve
 * their content on it. `isPrimary` names the canonical host: sessions are
 * host-scoped cookies, so every other host 301s there and portal logins
 * always land on one origin.
 */
const definition = {
  name: 'SiteDomain',
  table: 'site_domains',
  primaryKey: 'id',
  autoIncrement: true,

  // Owned through the site, which belongs to a team, so the owner is the set of
  // site ids the caller's team owns rather than a single id (stacksjs/stacks#2375).
  ownership: siteOwnership() as ModelOwnership,

  traits: {
    useTimestamps: true,
    observe: true, // domain changes clear the host-resolution cache

    useApi: {
      uri: 'site-domains',
      routes: ['index', 'store', 'show', 'update', 'destroy'],
      middleware: ['auth'],
    },
  },

  belongsTo: ['Site'],

  attributes: {
    domain: {
      required: true,
      order: 1,
      fillable: true,
      unique: true,
      validation: {
        rule: schema.string().min(4).max(253) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.internet.domainName(),
    },

    isPrimary: {
      required: false,
      order: 2,
      fillable: true,
      default: false,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
      },
      factory: (): boolean => false,
    },

    verifiedAt: {
      required: false,
      order: 3,
      fillable: false,
      guarded: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
      factory: (): null => null,
    },

    sslStatus: {
      required: false,
      order: 4,
      fillable: false,
      guarded: true,
      default: 'pending',
      validation: {
        rule: schema.enum(['pending', 'issued', 'failed'] as const) as InferredEnumValidator<'pending' | 'issued' | 'failed'>,
      },
      factory: (): string => 'pending',
    },
  },

  dashboard: {
    columns: ['domain', 'site', 'isPrimary', 'sslStatus', 'verifiedAt'],
  },
} as const

const SiteDomainModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default SiteDomainModel

import type { Faker, ModelOwnership, StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel, siteOwnership } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

/**
 * A path-level redirect on a site. Written automatically when a page's slug
 * or ancestry changes (`source: 'slug-change'`) so old links keep working,
 * and manually from the dashboard (`source: 'manual'`). Resolved by the CMS
 * fallback after page lookup misses.
 */
const definition = {
  name: 'Redirect',
  table: 'redirects',
  primaryKey: 'id',
  autoIncrement: true,

  indexes: [
    {
      name: 'redirects_site_from_unique',
      columns: ['site_id', 'from_path'],
      unique: true,
    },
  ],

  // Owned through the site, which belongs to a team, so the owner is the set of
  // site ids the caller's team owns rather than a single id (stacksjs/stacks#2375).
  ownership: siteOwnership() as ModelOwnership,

  traits: {
    // So a fresh seed fills its dashboard page (stacksjs/stacks#3000).
    useSeeder: { count: 5 },
    useTimestamps: true,
    useApi: {
      middleware: ['auth'],
      uri: 'redirects',
      routes: ['index', 'store', 'show', 'update', 'destroy'],
    },
  },

  belongsTo: ['Site'],

  attributes: {
    fromPath: {
      required: true,
      order: 1,
      fillable: true,
      validation: {
        rule: schema.string().max(2048) as StringValidatorType,
      },
      factory: (faker: Faker): string => `/${faker.lorem.slug()}`,
    },

    toPath: {
      required: true,
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().max(2048) as StringValidatorType,
      },
      factory: (faker: Faker): string => `/${faker.lorem.slug()}`,
    },

    statusCode: {
      required: false,
      order: 3,
      fillable: true,
      default: 301,
      validation: {
        // schema.enum is string-typed; the numeric range pins 301/302 (the
        // read path coerces anything else to 301 anyway).
        rule: schema.number().min(301).max(302) as NumberValidatorType,
      },
      factory: (): number => 301,
    },

    source: {
      required: false,
      order: 4,
      fillable: true,
      default: 'manual',
      validation: {
        rule: schema.enum(['slug-change', 'manual'] as const) as InferredEnumValidator<'slug-change' | 'manual'>,
      },
      factory: (): string => 'manual',
    },
  },
} as const

const RedirectModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default RedirectModel

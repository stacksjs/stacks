import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { JsonValidatorType, NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

/**
 * A snapshot of a Page's document taken just before an overwrite - restoring
 * is copying the snapshot back and recording a new revision of what it
 * replaced. One row per save (the previous state), pruned to the newest N per
 * page (`config.cms.revisions.keep`).
 *
 * No `useApi`: revisions are read and restored through the CMS actions, never
 * CRUD'd directly.
 */
const definition = {
  name: 'PageRevision',
  table: 'page_revisions',
  primaryKey: 'id',
  autoIncrement: true,

  indexes: [
    {
      name: 'page_revisions_page_revision_unique',
      columns: ['page_id', 'revision'],
      unique: true,
    },
  ],

  traits: {
    // So a fresh seed fills its dashboard page (stacksjs/stacks#3000).
    useSeeder: { count: 10 },
    useTimestamps: true,
  },

  belongsTo: ['Page', 'Author'],

  attributes: {
    /** Monotonic per page, starting at 1. */
    revision: {
      required: true,
      order: 1,
      fillable: true,
      validation: {
        rule: schema.number().min(1) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 1, max: 20 }),
    },

    title: {
      required: true,
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.lorem.sentence(),
    },

    blocks: {
      required: false,
      order: 3,
      fillable: true,
      validation: {
        rule: schema.json() as JsonValidatorType,
      },
      factory: (): string => JSON.stringify([]),
    },

    metaDescription: {
      required: false,
      order: 4,
      fillable: true,
      validation: {
        rule: schema.string().max(320) as StringValidatorType,
      },
      factory: (): null => null,
    },

    /** Editor-supplied note ("reworded hero for spring"), optional. */
    note: {
      required: false,
      order: 5,
      fillable: true,
      validation: {
        rule: schema.string().max(500) as StringValidatorType,
      },
      factory: (): null => null,
    },
  },
} as const

const PageRevisionModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default PageRevisionModel

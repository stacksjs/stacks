import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const tagNames = [
  'javascript',
  'typescript',
  'stx',
  'react',
  'nodejs',
  'database',
  'performance',
  'security',
  'api',
  'testing',
  'devops',
  'cloud',
  'frontend',
  'backend',
  'mobile',
]

const definition = {
  name: 'Tag',
  table: 'tags',
  primaryKey: 'id',
  autoIncrement: true,

  // A reference table: no row here has a per-caller owner, so there is nothing
  // to scope by and writes are an administrative concern gated by `middleware`.
  // Declared rather than left silent so `security.api.rowScoping: 'deny'` can
  // tell "considered" from "nobody thought about it" (stacksjs/stacks#2375).
  ownership: false,

  traits: {
    useUuid: true,
    useTimestamps: true,
    useSeeder: {
      count: tagNames.length as number,
      fixtures: tagNames.map(name => ({ name, slug: name })) as readonly Record<string, unknown>[],
    },
    useApi: {
      // Public catalog: anyone may browse, and only an admin may write. The
      // rows belong to the store, so `auth` alone let any signed-in customer
      // change them. Reads are declared because the trait defaults both sides
      // to `auth` (stacksjs/stacks#2224).
      middleware: { read: [], write: ['auth', 'role:admin'] },
      uri: 'tags',
      routes: ['index', 'store', 'show', 'update', 'destroy'],
    },
  },

  belongsToMany: {
    posts: {
      model: 'Post',
      table: 'taggable_models',
      foreignKey: 'tag_id',
      relatedKey: 'taggable_id',
      pivot: {
        columns: {
          taggable_type: { default: 'posts' },
        },
        timestamps: true,
        uniques: [['tag_id', 'taggable_id', 'taggable_type']],
      },
    },
  },

  attributes: {
    name: {
      required: true,
      unique: true,
      fillable: true,
      validation: {
        rule: schema.string().min(2).max(50) as StringValidatorType,
        message: {
          min: 'Tag name must have at least 2 characters',
          max: 'Tag name must have at most 50 characters',
        },
      },
      factory: (faker: Faker): string => `tag-${faker.string.alphanumeric(12).toLowerCase()}`,
    },

    slug: {
      required: true,
      unique: true,
      fillable: true,
      validation: {
        rule: schema.string().min(2).max(50) as StringValidatorType,
      },
      factory: (faker: Faker): string => `tag-${faker.string.alphanumeric(12).toLowerCase()}`,
    },

    description: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.lorem.sentence(),
    },

    color: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.string().max(20) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['blue', 'green', 'red', 'purple', 'yellow', 'orange', 'pink', 'gray']),
    },
  },

  dashboard: {
    // Prose, asked for in a box with room for it.
    fields: {
      description: { input: 'longtext' },
    },
  },
} as const

const TagModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default TagModel

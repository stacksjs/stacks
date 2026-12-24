import type { Faker, ModelOwnership, StacksModelStatic } from '@stacksjs/orm'
import type { BooleanValidatorType, InferredEnumValidator, NumberValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel, siteOwnership } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'Post',
  table: 'posts',
  primaryKey: 'id',
  autoIncrement: true,

  // Owned through the site, which belongs to a team, so the owner is the set of
  // site ids the caller's team owns rather than a single id (stacksjs/stacks#2375).
  ownership: siteOwnership() as ModelOwnership,

  traits: {
    // So a fresh seed fills its dashboard page (stacksjs/stacks#3000).
    useSeeder: { count: 10 },
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'title', 'slug', 'authorId', 'views', 'status', 'poster', 'focusKeyword', 'metaDescription', 'canonicalUrl'],
      // `content`, not `body` - the column is `content`, and the old spelling
      // silently indexed nothing. `comments` likewise was never a column, and
      // nor was `author`: the column is `author_id`, which is worth showing and
      // filtering on but is not free text to search.
      searchable: ['title', 'slug', 'content', 'excerpt', 'focusKeyword', 'metaDescription'],
      sortable: ['published_at', 'views'],
      filterable: ['status'],
    },

    // No faker seeding. The public blog is markdown-based (content/blog/*.md)
    // rendered by BunPress; this model backs the CMS dashboard only.
    // `commentable`, not `commentables`: define-model checks the singular key,
    // so the plural spelling left the trait inert. Now that the commentable
    // trait targets the real `commentables` table, activating it is correct.
    commentable: true,
    useApi: {
      // Admin surface now: the table carries drafts, and a public read route
      // is how drafts leak. Public visitors get published posts through the
      // site's own routes/pages, which filter by status themselves.
      middleware: ['auth'],
      uri: 'posts',
      routes: ['index', 'store', 'show', 'update', 'destroy'],
    },
  },

  belongsTo: ['Author', 'Site'],
  belongsToMany: {
    categories: {
      model: 'Categorizable',
      table: 'categorizable_models',
      foreignKey: 'categorizable_id',
      relatedKey: 'category_id',
      pivot: {
        columns: {
          categorizable_type: { default: 'posts' },
        },
        timestamps: true,
        uniques: [['category_id', 'categorizable_id', 'categorizable_type']],
      },
    },
    tags: {
      model: 'Tag',
      table: 'taggable_models',
      foreignKey: 'taggable_id',
      relatedKey: 'tag_id',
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
    title: {
      required: true,
      order: 1,
      fillable: true,
      validation: {
        rule: schema.string().min(3).max(255) as StringValidatorType,
        message: {
          min: 'Title must have a minimum of 3 characters',
          max: 'Title must have a maximum of 255 characters',
        },
      },
      factory: (faker: Faker): string => faker.lorem.sentence(),
    },

    /**
     * URL identity: `/news/{slug}` beats `/blog/{id}` for a public site.
     * Nullable for pre-slug rows; the RSS/sitemap actions fall back to id.
     */
    slug: {
      required: false,
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.lorem.slug(),
    },
    poster: {
      required: false,
      order: 4,
      fillable: true,
      validation: {
        rule: schema.string().url() as StringValidatorType,
        message: {
          url: 'Poster must be a valid URL',
        },
      },
      factory: (faker: Faker): string => faker.image.url().substring(0, 255),
    },

    content: {
      required: true,
      order: 5,
      fillable: true,
      validation: {
        rule: schema.string().min(10).max(100000) as StringValidatorType,
        message: {
          min: 'Post body must have a minimum of 10 characters',
          max: 'Post body must have a maximum of 100000 characters',
        },
      },
      factory: (faker: Faker): string => faker.lorem.paragraphs(1),
    },

    excerpt: {
      required: false,
      order: 6,
      fillable: true,
      validation: {
        rule: schema.string().min(10).max(500) as StringValidatorType,
        message: {
          min: 'Excerpt must have a minimum of 10 characters',
          max: 'Excerpt must have a maximum of 500 characters',
        },
      },
      factory: (faker: Faker): string => faker.lorem.paragraph(),
    },

    focusKeyword: {
      required: false,
      order: 7,
      fillable: true,
      validation: {
        rule: schema.string().max(100) as StringValidatorType,
        message: {
          max: 'Focus keyword must have a maximum of 100 characters',
        },
      },
    },

    metaDescription: {
      required: false,
      order: 8,
      fillable: true,
      validation: {
        rule: schema.string().max(160) as StringValidatorType,
        message: {
          max: 'Meta description must have a maximum of 160 characters',
        },
      },
    },

    canonicalUrl: {
      required: false,
      order: 9,
      fillable: true,
      validation: {
        rule: schema.string().url() as StringValidatorType,
        message: {
          url: 'Canonical URL must be a valid URL',
        },
      },
    },

    views: {
      required: false,
      order: 10,
      fillable: true,
      default: 0,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
        message: {
          min: 'Views count cannot be negative',
        },
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 1000 }),
    },

    publishedAt: {
      required: false,
      order: 11,
      fillable: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
        message: {
          timestamp: 'Published timestamp must be a valid timestamp',
        },
      },
      factory: (faker: Faker): string => {
        const date = faker.date.past()
        return date.toISOString().slice(0, 19).replace('T', ' ')
      },
    },

    status: {
      required: true,
      order: 12,
      fillable: true,
      default: 'draft',
      validation: {
        rule: schema.enum(['published', 'draft', 'archived']) as InferredEnumValidator<'published' | 'draft' | 'archived'>,
        message: {
          enum: 'Status must be either published, draft, or archived',
        },
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['published', 'draft', 'archived']),
    },

    isFeatured: {
      required: false,
      order: 13,
      fillable: true,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
        message: {
          boolean: 'Featured must be yes or no',
        },
      },
      factory: (faker: Faker): boolean => faker.datatype.boolean(),
    },
  },

  dashboard: {
    // Chosen as a file. Its address is what is stored, as before.
    // Prose, asked for in a box with room for it.
    fields: {
      poster: { input: 'upload', accept: 'image/*' },
      content: { input: 'longtext' },
      excerpt: { input: 'longtext' },
      metaDescription: { input: 'longtext' },
      canonicalUrl: { input: 'url', format: 'link' },
    },
  },
} as const

const PostModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default PostModel

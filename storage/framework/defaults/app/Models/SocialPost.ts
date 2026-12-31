import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, NumberValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'SocialPost',
  table: 'social_posts',
  primaryKey: 'id',
  autoIncrement: true,

  traits: {
    gdpr: { erasure: 'delete', basis: 'contract', purpose: 'Social posts the user scheduled' },
    useUuid: true,
    useTimestamps: true,
    useSeeder: {
      count: 20,
    },
    useApi: {
      uri: 'social-posts',
      routes: ['index', 'store', 'show', 'update', 'destroy'],
      middleware: ['auth'],
    },
    useSearch: {
      displayable: ['id', 'content', 'platform', 'status', 'scheduledAt', 'publishedAt', 'reach'],
      searchable: ['content', 'externalId'],
      sortable: ['platform', 'status', 'scheduledAt', 'publishedAt', 'reach', 'createdAt', 'updatedAt'],
      filterable: ['platform', 'status', 'userId'],
    },
    observe: true,
  },

  belongsTo: ['User'],

  attributes: {
    content: {
      personal: true,
      required: true,
      fillable: true,
      validation: {
        rule: schema.string().min(1).max(2000) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.lorem.paragraph(),
    },

    platform: {
      required: true,
      fillable: true,
      validation: {
        rule: schema.enum(['twitter', 'facebook', 'instagram', 'linkedin', 'tiktok', 'youtube']) as InferredEnumValidator<'twitter' | 'facebook' | 'instagram' | 'linkedin' | 'tiktok' | 'youtube'>,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['twitter', 'facebook', 'instagram', 'linkedin', 'tiktok']),
    },

    status: {
      required: true,
      fillable: true,
      default: 'draft',
      validation: {
        rule: schema.enum(['draft', 'scheduled', 'published', 'failed']) as InferredEnumValidator<'draft' | 'scheduled' | 'published' | 'failed'>,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['draft', 'scheduled', 'published', 'published', 'published']),
    },

    scheduledAt: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
      factory: (faker: Faker): string => {
        return faker.date.soon({ days: 7 }).toISOString().slice(0, 19).replace('T', ' ')
      },
    },

    publishedAt: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
      factory: (faker: Faker): string | null => {
        if (faker.datatype.boolean()) {
          return faker.date.recent({ days: 14 }).toISOString().slice(0, 19).replace('T', ' ')
        }

        return null
      },
    },

    likes: {
      required: false,
      fillable: true,
      default: 0,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 5000 }),
    },

    shares: {
      required: false,
      fillable: true,
      default: 0,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 500 }),
    },

    comments: {
      required: false,
      fillable: true,
      default: 0,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 200 }),
    },

    reach: {
      required: false,
      fillable: true,
      default: 0,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 50000 }),
    },

    imageUrl: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.string().url() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.image.url(),
    },

    externalId: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.string.alphanumeric(20),
    },
  },

  dashboard: {
    columns: ['content', 'platform', 'status', 'scheduledAt', 'publishedAt', 'likes'],
    // Prose, asked for in a box with room for it.
    // An address that leads to a picture: shown as one.
    fields: {
      content: { input: 'longtext' },
      imageUrl: { input: 'url', format: 'image' },
    },
  },
} as const

const SocialPostModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default SocialPostModel

import type { Faker, ModelOwnership, StacksModelStatic } from '@stacksjs/orm'
import type { NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel, parentOwnership } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

/**
 * Card comment for the dashboard Kanban surface.
 *
 * Each comment belongs to a card and (optionally) to the user who
 * wrote it. Anonymous comments are allowed via nullable `user_id` —
 * makes the dev dashboard usable on localhost without an auth round-
 * trip, and supports system-generated activity entries.
 *
 * Distinct from `Comment` (which is post-specific) so the schemas
 * don't fight: post comments carry `author_name`/`author_email` for
 * public commenters; card comments are internal-only and lean on
 * the `user_id` FK for attribution.
 */
const definition = {
  name: 'CardComment',
  table: 'card_comments',
  primaryKey: 'id',
  autoIncrement: true,

  traits: {
    gdpr: { erasure: 'keep', basis: 'legitimate_interests', purpose: 'Shared board discussion, attributed to the (anonymized) author' },
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'cardId', 'userId', 'body', 'createdAt'],
      searchable: ['body'],
      sortable: ['createdAt'],
      filterable: ['cardId'],
    },

    useSeeder: { count: 0 },

    useApi: {
      uri: 'card-comments',
      routes: ['index', 'store', 'show', 'update', 'destroy'],
      middleware: ['auth'],
    },
  },

  belongsTo: ['Card', 'User'],
  ownership: parentOwnership('Card', 'card_id') as ModelOwnership,

  attributes: {
    cardId: {
      order: 1,
      fillable: true,
      validation: { rule: schema.number().required() as NumberValidatorType },
    },

    userId: {
      order: 2,
      fillable: false,
      guarded: true,
      validation: { rule: schema.number() as NumberValidatorType },
    },

    body: {
      order: 3,
      fillable: true,
      validation: { rule: schema.string().required().min(1).max(10000) as StringValidatorType },
      factory: (faker: Faker): string => faker.lorem.sentence(),
    },
  },

  dashboard: {
    enabled: false,
    // Prose, asked for in a box with room for it.
    fields: {
      body: { input: 'longtext' },
    },
  },
} as const

const CardCommentModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default CardCommentModel

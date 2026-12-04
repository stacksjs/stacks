import { defineModel, selfOwnership } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

export default defineModel({
  name: 'Activity',
  table: 'activities',
  primaryKey: 'id',
  autoIncrement: true,

  // The generated routes show a person their own activity. A row's `team_id`
  // would otherwise scope them to the whole team, handing every member the
  // other members' addresses; a team's feed is read through an action that
  // checks the reader's role.
  ownership: selfOwnership('user_id'),

  traits: {
    gdpr: { erasure: 'anonymize', basis: 'legitimate_interests', purpose: 'Activity feed' },
    useUuid: true,
    useTimestamps: true,
    useSeeder: {
      count: 50,
    },
    useApi: {
      uri: 'activities',
      routes: ['index', 'show'],
      middleware: ['auth'],
    },
  },

  belongsTo: ['User'],

  attributes: {
    type: {
      required: true,
      fillable: true,
      validation: {
        rule: schema.string().max(50),
      },
      factory: faker => faker.helpers.arrayElement([
        'user.created', 'user.updated', 'user.deleted',
        'order.created', 'order.completed', 'order.cancelled',
        'product.created', 'product.updated', 'product.deleted',
        'post.published', 'comment.approved', 'login.success',
        'login.failed', 'subscription.renewed', 'payment.received',
      ]),
    },

    description: {
      required: true,
      fillable: true,
      validation: {
        rule: schema.string().max(500),
      },
      factory: faker => faker.lorem.sentence(),
    },

    subjectType: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.string().max(100),
      },
      factory: faker => faker.helpers.arrayElement(['User', 'Order', 'Product', 'Post', 'Comment', 'Subscription']),
    },

    subjectId: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.number(),
      },
      factory: faker => faker.number.int({ min: 1, max: 100 }),
    },

    causer: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.string().max(100),
      },
      factory: faker => faker.person.fullName(),
    },

    properties: {
      required: false,
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string(),
      },
      factory: () => JSON.stringify({ ip: '192.168.1.1', browser: 'Chrome' }),
    },

    // The team the subject belongs to, so a team reads its own feed.
    teamId: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.number(),
      },
    },

    // The router's request id (`X-Request-Id`), to match a row to its request's logs.
    requestId: {
      required: false,
      fillable: true,
      validation: {
        rule: schema.string().max(100),
      },
    },

    // On an update, each attribute that changed: JSON `{ name: { from, to } }`.
    changes: {
      required: false,
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string(),
      },
    },

    ipAddress: {
      personal: true,
      required: false,
      fillable: true,
      validation: {
        rule: schema.string().max(45),
      },
      factory: faker => faker.internet.ip(),
    },
  },

  dashboard: {
    columns: ['description', 'type', 'subjectType', 'causer', 'createdAt'],
  },
} as const)

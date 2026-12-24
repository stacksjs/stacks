import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'SubscriberEmail',
  table: 'subscriber_emails',
  primaryKey: 'id',
  autoIncrement: true,
  belongsTo: ['Subscriber'],

  traits: {
    gdpr: { subject: { via: 'Subscriber' }, erasure: 'delete', basis: 'consent', purpose: 'Newsletter subscription addresses' },
    useUuid: true,
    useTimestamps: true,
    useApi: {
      uri: 'subscriber-emails',
      routes: ['index', 'show'],
      // SubscriberEmail rows are PII (email + signup source). Without
      // this gate, anyone can scrape the list at GET /api/subscriber-emails.
      // Apps that genuinely want a public list (e.g. a transparency
      // page) can override the model in `app/Models/`.
      middleware: ['auth', 'role:admin'],
    },
  },

  attributes: {
    email: {
      personal: true,
      required: true,
      fillable: true,
      validation: {
        rule: schema.string().email().max(255) as StringValidatorType,
        message: {
          string: 'email must be a string',
          required: 'email is required',
          email: 'email must be a valid email address',
          max: 'email must have a maximum of 255 characters',
        },
      },
      factory: (faker: Faker): string => faker.internet.email(),
    },

    source: {
      required: false,
      fillable: true,
      default: 'homepage',
      validation: {
        rule: schema.string().max(100) as StringValidatorType,
        message: {
          string: 'source must be a string',
          max: 'source must have a maximum of 100 characters',
        },
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['homepage', 'blog', 'landing-page', 'api', 'import']),
    },
  },
} as const

const SubscriberEmailModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default SubscriberEmailModel

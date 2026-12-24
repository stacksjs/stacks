import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, JsonValidatorType, NumberValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

/**
 * One submission of a Form. `values` is the validated field map; `email` and
 * `name` are extracted into typed columns at submit time (from the fields the
 * form's settings name, defaulting to the first email field) so lookups,
 * dedupe and confirmation addressing never need JSON extraction SQL.
 *
 * No `useApi`: public writes and admin reads both go through the
 * `@stacksjs/forms` routes, which own spam guards, payment states and
 * site scoping.
 */
const definition = {
  name: 'FormSubmission',
  table: 'form_submissions',
  primaryKey: 'id',
  autoIncrement: true,

  traits: {
    // So a fresh seed fills its dashboard page (stacksjs/stacks#3000).
    useSeeder: { count: 10 },
    gdpr: { subject: { email: 'email' }, erasure: 'anonymize', basis: 'consent', purpose: 'Form submissions' },
    useUuid: true,
    useTimestamps: true,
  },

  belongsTo: ['Form', 'Site'],

  attributes: {
    /** Validated { [fieldName]: value } JSON. Named data, not values - values is a SQL keyword. */
    data: {
      personal: true,
      required: true,
      order: 1,
      fillable: true,
      validation: {
        rule: schema.json() as JsonValidatorType,
      },
      factory: (): string => JSON.stringify({}),
    },

    email: {
      personal: true,
      required: false,
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().email().max(255) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.internet.email(),
    },

    name: {
      personal: true,
      required: false,
      order: 3,
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.person.fullName(),
    },

    status: {
      required: false,
      order: 4,
      fillable: true,
      default: 'complete',
      validation: {
        rule: schema.enum(['pending_payment', 'complete', 'spam'] as const) as InferredEnumValidator<'pending_payment' | 'complete' | 'spam'>,
      },
      factory: (): string => 'complete',
    },

    /** Server-computed. Never trusted from the client. */
    amountCents: {
      required: false,
      order: 5,
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (): null => null,
    },

    paymentIntentId: {
      required: false,
      order: 6,
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
      factory: (): null => null,
    },

    ip: {
      personal: true,
      required: false,
      order: 7,
      fillable: true,
      validation: {
        rule: schema.string().max(64) as StringValidatorType,
      },
      factory: (): null => null,
    },

    submittedAt: {
      required: false,
      order: 8,
      fillable: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
      factory: (faker: Faker): string => {
        const date = faker.date.recent()
        return date.toISOString().slice(0, 19).replace('T', ' ')
      },
    },
  },
} as const

const FormSubmissionModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default FormSubmissionModel

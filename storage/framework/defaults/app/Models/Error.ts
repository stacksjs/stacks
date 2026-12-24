import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'Error',
  table: 'errors',
  primaryKey: 'id',
  autoIncrement: true,

  indexes: [
    {
      name: 'errors_created_at_index',
      columns: ['created_at'],
    },
  ],

  traits: {
    // So a fresh seed fills its dashboard page (stacksjs/stacks#3000).
    useSeeder: { count: 10 },
    useTimestamps: true,
  },

  attributes: {
    type: {
      fillable: true,
      validation: {
        rule: schema.string().required().max(255) as StringValidatorType,
        message: {
          max: 'type must have a maximum of 255 characters',
        },
      },
      factory: (faker: Faker): string => faker.system.fileType(),
    },

    message: {
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string().required() as StringValidatorType,
        message: {
          string: 'message must be a string',
        },
      },
      factory: (faker: Faker): string => faker.lorem.sentence(),
    },

    stack: {
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
        message: {
          string: 'stack must be a text',
        },
      },
      factory: (faker: Faker): string => faker.system.filePath(),
    },

    /**
     * The HTTP status the error carried, and only that.
     *
     * It used to mean two things: the factory seeds an HTTP status while
     * `resolveGroup` wrote 1 and `ignoreGroup` wrote 2 into the same column
     * to mean resolved and ignored. So resolving an error destroyed its
     * status, and a seeded error could never read as resolved because no
     * factory row is ever 1 (stacksjs/stacks#2923). Triage now lives in
     * `resolution`.
     */
    status: {
      fillable: true,
      validation: {
        rule: schema.number() as NumberValidatorType,
        message: {
          number: 'status must be a number',
        },
      },
      factory: (faker: Faker): number => faker.number.int({ min: 400, max: 500 }),
    },

    /** Where this error sits in triage. Separate from `status`, see above. */
    resolution: {
      required: true,
      fillable: true,
      default: 'unresolved',
      validation: {
        rule: schema.enum(['unresolved', 'resolved', 'ignored']) as InferredEnumValidator<'unresolved' | 'resolved' | 'ignored'>,
      },
      factory: (): string => 'unresolved',
    },

    additional_info: {
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
        message: {
          string: 'additional_info must be a text',
        },
      },
      factory: (faker: Faker): string => faker.lorem.paragraph(),
    },
  },

  dashboard: {
    columns: ['type', 'message', 'status', 'createdAt'],
  },
} as const

const ErrorModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default ErrorModel

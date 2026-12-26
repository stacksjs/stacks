import type { Attributes } from '@stacksjs/types'
import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, NumberValidatorType, StringValidatorType, TimestampTzValidatorType } from '@stacksjs/validation/runtime'
import { defineModel, formatDate } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

function receiptTimestamp(value: unknown): string {
  if (typeof value === 'number')
    return formatDate(value <= 2147483647 ? value * 1000 : value)

  if (typeof value === 'string' && /^\d{10}$/.test(value))
    return formatDate(Number(value) * 1000)

  return formatDate(value as Date | string)
}

const definition = {
  name: 'Receipt',
  table: 'receipts',
  primaryKey: 'id',
  autoIncrement: true,
  belongsTo: ['PrintDevice'],

  /*
   * A receipt is a record OF a device, not of a customer - it chains to
   * `PrintDevice`, an unscoped catalog. Saying so explicitly is the honest
   * declaration; its writes want an admin gate rather than row scoping
   * (stacksjs/stacks#2412).
   */
  ownership: false,
  traits: {
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'printer', 'document', 'timestamp', 'status', 'size', 'pages', 'duration'],
      searchable: ['printer', 'document'],
      sortable: ['timestamp', 'status', 'size', 'pages', 'duration'],
      filterable: ['status'],
    },

    useSeeder: {
      count: 5,
    },

    useApi: {
      uri: 'print-logs',
      // An operations log, about everyone: no caller has rows of their own in it.
      middleware: ['auth', 'role:admin'],
    },

    observe: true,
  },

  attributes: {
    printer: {
      order: 1,
      fillable: true,
      validation: {
        rule: schema.string().max(100) as StringValidatorType,
        message: {
          max: 'Printer name must have a maximum of 100 characters',
        },
      },
      factory: (faker: Faker): string => faker.company.name(),
    },

    document: {
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().required().max(100) as StringValidatorType,
        message: {
          max: 'Document name must have a maximum of 100 characters',
        },
      },
      factory: (faker: Faker): string => faker.system.fileName(),
    },

    timestamp: {
      order: 3,
      fillable: true,
      validation: {
        rule: schema.timestampTz().required() as TimestampTzValidatorType,
        message: {
          timestampTz: 'Invalid date format',
        },
      },
      factory: (faker: Faker): string => faker.date.recent().toISOString(),
    },

    status: {
      order: 4,
      fillable: true,
      validation: {
        rule: schema.enum(['success', 'failed', 'warning']).required() as InferredEnumValidator<'success' | 'failed' | 'warning'>,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['success', 'failed', 'warning']),
    },

    size: {
      default: 0,
      order: 5,
      fillable: true,
      validation: {
        rule: schema.number().min(0).max(100) as NumberValidatorType,
        message: {
          max: 'Size must be less than or equal to 100',
        },
      },
      factory: (faker: Faker): number => faker.number.int({ min: 1, max: 100 }),
    },

    pages: {
      default: 0,
      order: 6,
      fillable: true,
      validation: {
        rule: schema.number().min(0).max(50) as NumberValidatorType,
        message: {
          max: 'Pages must be less than or equal to 50',
        },
      },
      factory: (faker: Faker): number => faker.number.int({ min: 1, max: 50 }),
    },

    duration: {
      default: 0,
      order: 7,
      fillable: true,
      validation: {
        rule: schema.number().min(0).max(50) as NumberValidatorType,
        message: {
          max: 'Duration must be less than or equal to 50',
        },
      },
      factory: (faker: Faker): number => faker.number.int({ min: 1, max: 50 }),
    },
    metadata: {
      order: 8,
      fillable: true,
      default: '{}',
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
    },
  },

  set: {
    timestamp: (attributes: Attributes): string => receiptTimestamp(attributes.timestamp),
  },

  dashboard: {
    highlight: true,
  },
} as const

const ReceiptModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default ReceiptModel

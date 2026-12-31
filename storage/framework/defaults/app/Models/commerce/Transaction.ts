import type { Faker, ModelOwnership, StacksModelStatic } from '@stacksjs/orm'
import type { NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel, parentOwnership } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'Transaction',
  table: 'transactions',
  primaryKey: 'id',
  autoIncrement: true,

  // No owner of its own: these rows are owned by whoever owns the order's customer
  // (stacksjs/stacks#2375). Resolved through the parent so it follows any change
  // to how Order decides ownership.
  ownership: parentOwnership('Order', 'order_id') as ModelOwnership,

  traits: {
    gdpr: { subject: { via: 'Order' }, erasure: 'anonymize', basis: 'legal_obligation', purpose: 'Payment transactions, kept for tax and accounting' },
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'orderId', 'amount', 'status', 'paymentMethod', 'createdAt'],
      searchable: ['id', 'orderId', 'status', 'paymentMethod', 'transactionReference'],
      sortable: ['createdAt', 'amount'],
      filterable: ['status', 'paymentMethod'],
    },

    useSeeder: {
      count: 20,
    },

    useApi: {
      uri: 'transactions',
      middleware: ['auth'],
      routes: ['index', 'show'],
    },

    observe: true,
  },

  belongsTo: ['Order'],

  attributes: {
    amount: {
      order: 2,
      fillable: true,
      validation: {
        // Integer minor units: the smallest amount is one cent, not 0.01 of one.
        rule: schema.number().integer().required().min(1) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 500, max: 50000 }),
    },

    status: {
      order: 3,
      fillable: true,
      validation: {
        rule: schema.string().required() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['PENDING', 'COMPLETED', 'FAILED', 'REFUNDED']),
    },

    paymentMethod: {
      order: 4,
      fillable: true,
      validation: {
        rule: schema.string().required() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['CREDIT_CARD', 'DEBIT_CARD', 'CASH', 'WALLET']),
    },

    paymentDetails: {
      personal: true,
      order: 5,
      fillable: true,
      hidden: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      factory: (faker: Faker): string => {
        const paymentMethod = faker.helpers.arrayElement(['CREDIT_CARD', 'DEBIT_CARD', 'CASH', 'WALLET'])

        let details

        if (paymentMethod === 'CREDIT_CARD' || paymentMethod === 'DEBIT_CARD') {
          details = {
            last4: faker.finance.creditCardNumber('####'),
            expiry: `${faker.date.future().getMonth() + 1}/${String(faker.date.future().getFullYear()).slice(-2)}`,
            brand: faker.helpers.arrayElement(['Visa', 'Mastercard', 'Amex', 'Discover']),
          }
        }
        else if (paymentMethod === 'WALLET') {
          details = {
            wallet_id: faker.string.uuid(),
            transaction_id: faker.string.alphanumeric(12),
          }
        }
        else {
          details = {
            receipt_number: faker.string.alphanumeric(8).toUpperCase(),
          }
        }

        return JSON.stringify(details)
      },
    },

    transactionReference: {
      order: 6,
      fillable: true,
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.string.alphanumeric(16).toUpperCase(),
    },

    loyaltyPointsEarned: {
      order: 7,
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 100 }),
    },

    loyaltyPointsRedeemed: {
      order: 8,
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 50 }),
    },
  },

  dashboard: {
    highlight: true,
  },
} as const

const TransactionModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default TransactionModel

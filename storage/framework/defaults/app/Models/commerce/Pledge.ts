import type { Faker, ModelOwnership, StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { customerOwnership, defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

/**
 * A fund-a-need pledge.
 *
 * Fund-a-need is the part of a benefit auction that is not an auction: the room
 * is asked to give at fixed levels and nobody competes for anything. It shares
 * the auction only for the tally board, which is why a pledge has an amount and
 * a level but no lot, no increment and no winner.
 */
const definition = {
  name: 'Pledge',
  table: 'pledges',
  primaryKey: 'id',
  autoIncrement: true,

  traits: {
    gdpr: { subject: { via: 'Customer' }, erasure: 'anonymize', basis: 'legal_obligation', purpose: 'Donation pledges, kept for receipts' },
    useUuid: true,
    useTimestamps: true,

    useSearch: {
      displayable: ['id', 'donorName', 'amount', 'level', 'status'],
      searchable: ['donorName', 'donorEmail', 'level'],
      sortable: ['createdAt', 'amount'],
      filterable: ['status', 'level'],
    },

    useApi: {
      uri: 'pledges',
      middleware: ['auth'],
    },

    observe: true,
  },

  /*
   * A pledge is made BY someone. It chained only to `Auction`, an unscoped
   * catalog, so there was no owner to resolve and its writes stayed denied
   * (stacksjs/stacks#2412).
   */
  belongsTo: ['Auction', 'Customer'],

  ownership: customerOwnership() as ModelOwnership,

  indexes: [
    { name: 'pledges_auction_id_index', columns: ['auction_id'] },
    { name: 'pledges_status_index', columns: ['status'] },
  ],

  attributes: {
    donorName: {
      personal: true,
      order: 1,
      fillable: true,
      validation: {
        rule: schema.string().required().max(160) as StringValidatorType,
        message: {
          required: 'Donor name is required',
        },
      },
      factory: (faker: Faker): string => faker.person.fullName(),
    },

    donorEmail: {
      personal: true,
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().email().required() as StringValidatorType,
        message: {
          required: 'Donor email is required',
        },
      },
      factory: (faker: Faker): string => faker.internet.email().toLowerCase(),
    },

    /** The gift, in cents. */
    amount: {
      order: 3,
      fillable: true,
      validation: {
        rule: schema.number().required().min(1) as NumberValidatorType,
        message: {
          required: 'A pledge amount is required',
        },
      },
      factory: (faker: Faker): number => faker.helpers.arrayElement([25000, 50000, 100000, 250000, 500000]),
    },

    /** The paddle-raise tier this came from, for the tally board. */
    level: {
      order: 4,
      fillable: true,
      validation: {
        rule: schema.string().max(40) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['250', '500', '1000', '2500', '5000']),
    },

    /**
     * Pledges made from the room are good the moment a paddle goes up; pledges
     * taken online are often confirmed by staff afterwards. Only `confirmed`
     * money counts toward a total anybody reports.
     */
    status: {
      default: 'confirmed',
      order: 5,
      fillable: true,
      validation: {
        rule: schema.enum(['pending', 'confirmed', 'cancelled']).required() as InferredEnumValidator<'pending' | 'confirmed' | 'cancelled'>,
      },
      factory: (): string => 'confirmed',
    },
  },

  dashboard: {
    icon: 'i-hugeicons-give-blood',
    label: 'Pledges',
  },
} as const

const PledgeModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default PledgeModel

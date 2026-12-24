import type { Faker, ModelOwnership, StacksModelStatic } from '@stacksjs/orm'
import type { DoubleValidatorType, InferredEnumValidator, NumberValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel, parentOwnership } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

/**
 * One address on a delivery route.
 *
 * `DeliveryRoute` records that a route happened and how far it went; this is
 * the route itself. Without it `stops` is an integer, which is enough to bill
 * a courier and not nearly enough to tell a customer where their order is: the
 * link from an order to the vehicle carrying it runs through here.
 *
 * Sequence is the planned order. `status` is what actually happened, which
 * diverges the moment a courier skips a building and comes back to it.
 */
const definition = {
  name: 'DeliveryStop',
  table: 'delivery_stops',
  primaryKey: 'id',
  autoIncrement: true,

  // No owner of its own: these rows are owned by whoever owns the order's customer
  // (stacksjs/stacks#2375). Resolved through the parent so it follows any change
  // to how Order decides ownership.
  ownership: parentOwnership('Order', 'order_id') as ModelOwnership,

  traits: {
    gdpr: { subject: { via: 'Order' }, erasure: 'anonymize', basis: 'contract', purpose: 'Delivering an order' },
    useUuid: true,
    useTimestamps: true,

    useSearch: {
      displayable: ['id', 'sequence', 'status', 'address', 'etaAt'],
      searchable: ['address', 'recipientName'],
      sortable: ['sequence', 'etaAt', 'createdAt'],
      filterable: ['status', 'type', 'deliveryRouteId'],
    },

    useSeeder: { count: 0 },

    useApi: {
      // A stop names a customer and their address. Staff only, both ways.
      // Customers reach their own stop through the order tracking route,
      // which authorises on the order's tracking token instead.
      middleware: ['auth'],
      uri: 'delivery-stops',
    },

    observe: true,
  },

  belongsTo: ['DeliveryRoute', 'Order'],

  attributes: {
    /** Position in the planned run, 1-based. */
    sequence: {
      order: 1,
      required: true,
      fillable: true,
      default: 1,
      validation: {
        rule: schema.number().required().min(1) as NumberValidatorType,
        message: { min: 'Sequence starts at 1' },
      },
      factory: (faker: Faker): number => faker.number.int({ min: 1, max: 20 }),
    },

    status: {
      order: 2,
      required: true,
      fillable: true,
      default: 'pending',
      validation: {
        rule: schema.enum(['pending', 'en_route', 'arrived', 'completed', 'failed', 'skipped']) as InferredEnumValidator<'pending' | 'en_route' | 'arrived' | 'completed' | 'failed' | 'skipped'>,
        message: {
          enum: 'Status must be one of: pending, en_route, arrived, completed, failed, skipped',
        },
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['pending', 'en_route', 'completed']),
    },

    address: {
      personal: true,
      order: 3,
      required: true,
      fillable: true,
      validation: { rule: schema.string().required().max(255) as StringValidatorType },
      factory: (faker: Faker): string => faker.location.streetAddress(true),
    },

    /**
     * Geocoded destination. Nullable because an address can arrive before it
     * resolves, and a stop with no coordinates is still a stop the courier can
     * complete; it just cannot be drawn.
     */
    latitude: {
      personal: true,
      order: 4,
      fillable: true,
      validation: { rule: schema.double().min(-90).max(90) as DoubleValidatorType },
      factory: (faker: Faker): number => faker.location.latitude(),
    },

    longitude: {
      personal: true,
      order: 5,
      fillable: true,
      validation: { rule: schema.double().min(-180).max(180) as DoubleValidatorType },
      factory: (faker: Faker): number => faker.location.longitude(),
    },

    recipientName: {
      personal: true,
      order: 6,
      fillable: true,
      validation: { rule: schema.string().max(255) as StringValidatorType },
      factory: (faker: Faker): string => faker.person.fullName(),
    },

    recipientPhone: {
      personal: true,
      order: 7,
      fillable: true,
      validation: { rule: schema.string().max(40) as StringValidatorType },
      factory: (faker: Faker): string => faker.phone.number(),
    },

    /** Current estimate, rewritten as the courier moves. */
    etaAt: {
      order: 8,
      fillable: true,
      validation: { rule: schema.timestamp() as TimestampValidatorType },
      factory: (): string => new Date(Date.now() + 25 * 60_000).toISOString(),
    },

    /**
     * When the customer was told the courier was close.
     *
     * The latch that makes "nearly there" fire once. Without it every ping
     * inside the radius sends another text, which is roughly one text every
     * four seconds for the last four hundred metres.
     */
    notifiedNearbyAt: {
      order: 9,
      fillable: true,
      validation: { rule: schema.timestamp() as TimestampValidatorType },
      factory: (): null => null,
    },

    /** When the courier crossed the arrival radius. */
    arrivedAt: {
      order: 10,
      fillable: true,
      validation: { rule: schema.timestamp() as TimestampValidatorType },
      factory: (): null => null,
    },

    /** When the handover finished. Together with `arrivedAt`, dwell time. */
    completedAt: {
      order: 11,
      fillable: true,
      validation: { rule: schema.timestamp() as TimestampValidatorType },
      factory: (): null => null,
    },

    /** Why a stop failed, or anything the courier needs to record. */
    notes: {
      personal: true,
      order: 12,
      fillable: true,
      validation: { rule: schema.string().max(1000) as StringValidatorType },
      factory: (): string => '',
    },

    /**
     * Which leg of the run this stop is.
     *
     * A delivery is two stops, not one: collect from the merchant, then hand
     * over to the customer. Without the distinction both legs look like a
     * dropoff, so arriving at the restaurant would tell the customer their
     * order is out for delivery, and collecting it would mark the order
     * delivered before it had left the kitchen.
     *
     * Defaults to `dropoff` so existing single-stop routes keep their meaning.
     */
    type: {
      order: 13,
      required: true,
      fillable: true,
      default: 'dropoff',
      validation: {
        rule: schema.enum(['pickup', 'dropoff']) as InferredEnumValidator<'pickup' | 'dropoff'>,
        message: { enum: 'Type must be one of: pickup, dropoff' },
      },
      factory: (): string => 'dropoff',
    },
  },

  dashboard: {
    highlight: true,
    // Prose, asked for in a box with room for it.
    fields: {
      notes: { input: 'longtext' },
    },
  },
} as const

const DeliveryStopModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default DeliveryStopModel

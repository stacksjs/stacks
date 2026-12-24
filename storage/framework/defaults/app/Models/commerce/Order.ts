import type { Faker, ModelOwnership, StacksModelStatic } from '@stacksjs/orm'
import type { DoubleValidatorType, NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { customerOwnership, defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'Order',
  table: 'orders',
  primaryKey: 'id',
  autoIncrement: true,

  // Rows belong to the caller's customer record, one hop from the user
  // (stacksjs/stacks#2375). Without this the generated writes are reachable by
  // any authenticated caller for any row.
  ownership: customerOwnership() as ModelOwnership,

  traits: {
    gdpr: { subject: { via: 'Customer' }, erasure: 'anonymize', basis: 'legal_obligation', purpose: 'Order fulfilment, kept for tax and accounting' },
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'customerId', 'status', 'totalAmount', 'orderType', 'createdAt'],
      searchable: ['id', 'customerId', 'status', 'orderType'],
      sortable: ['createdAt', 'updatedAt', 'totalAmount', 'estimatedDeliveryTime'],
      filterable: ['status', 'orderType', 'customerId'],
    },

    useSeeder: {
      count: 20,
    },

    useApi: {
      uri: 'orders',
      middleware: ['auth'],
      routes: ['index', 'show'],
    },

    observe: true,
  },

  hasMany: ['OrderItem', 'Payment', 'LicenseKey', 'DeliveryStop'],
  belongsTo: ['Customer', 'Coupon'],

  attributes: {
    status: {
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().required() as StringValidatorType,
      },
      /*
       * The canonical vocabulary is `OrderStatus` in
       * `commerce/src/orders/events.ts`, which is what `canTransition` and
       * `emitForStatus` are keyed on. The factory used to generate
       * PREPARING / READY / CANCELED, none of which are in that union, so
       * seeded orders could not legally transition anywhere.
       *
       * The column stays a free string rather than an enum: existing
       * databases hold the old spellings, and adding a CHECK constraint here
       * would fail their next migration rather than fix their data.
       */
      factory: (faker: Faker): string => faker.helpers.arrayElement(['PENDING', 'PROCESSING', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED']),
    },

    totalAmount: {
      order: 3,
      fillable: true,
      validation: {
        rule: schema.number().required().min(0) as NumberValidatorType,
      },
      // Integer minor units, like every commerce amount: 1999 is $19.99.
      factory: (faker: Faker): number => faker.number.int({ min: 1000, max: 50000 }),
    },

    currency: {
      order: 4,
      fillable: true,
      default: 'USD',
      validation: {
        rule: schema.string().required().max(3) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['USD', 'EUR', 'GBP', 'CAD', 'AUD']),
    },

    taxAmount: {
      default: 0,
      order: 5,
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 4000 }),
    },

    discountAmount: {
      default: 0,
      order: 6,
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 2000 }),
    },

    deliveryFee: {
      default: 0,
      order: 7,
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.helpers.arrayElement([0, 299, 499, 799]),
    },

    tipAmount: {
      default: 0,
      order: 8,
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 1500 }),
    },

    orderType: {
      order: 9,
      fillable: true,
      validation: {
        rule: schema.string().required() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['DINE_IN', 'TAKEOUT', 'DELIVERY']),
    },

    deliveryAddress: {
      personal: true,
      order: 10,
      fillable: true,
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.location.streetAddress(),
    },

    specialInstructions: {
      personal: true,
      order: 11,
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      factory: (faker: Faker): string | undefined => faker.helpers.maybe(() => faker.lorem.sentence(), { probability: 0.3 }),
    },

    estimatedDeliveryTime: {
      order: 12,
      fillable: true,
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      factory: (faker: Faker): string => {
        const now = new Date()
        const futureDate = new Date(now.getTime() + faker.number.int({ min: 15, max: 120 }) * 60000)
        return futureDate.toISOString()
      },
    },

    /**
     * Unguessable handle for the customer-facing tracking page.
     *
     * A tracking URL is opened from an SMS, on a phone, by someone who is not
     * signed in, so it authorises on possession of this token. Sequential
     * order ids would let anyone walk the table.
     */
    trackingToken: {
      order: 13,
      unique: true,
      hidden: true,
      guarded: true,
      validation: { rule: schema.string().max(64) as StringValidatorType },
      factory: (faker: Faker): string => faker.string.alphanumeric({ length: 32 }),
    },

    /** Geocoded delivery destination, so the map has somewhere to point. */
    deliveryLatitude: {
      personal: true,
      order: 14,
      fillable: true,
      validation: { rule: schema.double().min(-90).max(90) as DoubleValidatorType },
      factory: (faker: Faker): number => faker.location.latitude(),
    },

    deliveryLongitude: {
      personal: true,
      order: 15,
      fillable: true,
      validation: { rule: schema.double().min(-180).max(180) as DoubleValidatorType },
      factory: (faker: Faker): number => faker.location.longitude(),
    },

    appliedCouponId: {
      order: 16,
      fillable: true,
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      // Stored and shown, never resolved: nothing redeems or joins on it yet,
      // so what it holds is left to the feature that does. No factory, so a
      // seed does not invent one (stacksjs/stacks#3002).
    },
  },

  dashboard: {
    highlight: true,
  },
} as const

const OrderModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default OrderModel

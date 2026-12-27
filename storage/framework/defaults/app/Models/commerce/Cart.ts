import type { Faker, ModelOwnership, StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, NumberValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { customerOwnership, defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'Cart',
  table: 'carts',
  primaryKey: 'id',
  autoIncrement: true,

  // Rows belong to the caller's customer record, one hop from the user
  // (stacksjs/stacks#2375). Without this the generated writes are reachable by
  // any authenticated caller for any row.
  ownership: customerOwnership() as ModelOwnership,

  traits: {
    gdpr: { subject: { via: 'Customer' }, erasure: 'anonymize', basis: 'contract', purpose: 'Shopping cart' },
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'customerId', 'status', 'totalItems', 'subtotal', 'total', 'expiresAt'],
      searchable: ['id', 'customerId', 'status'],
      sortable: ['createdAt', 'updatedAt', 'expiresAt', 'total'],
      filterable: ['status', 'customerId'],
    },

    useSeeder: {
      count: 10,
    },

    useApi: {
      uri: 'carts',
      routes: ['index', 'show'],
      middleware: ['auth'],
    },

    observe: true,
  },

  hasMany: ['CartItem'],
  belongsTo: ['Customer', 'Coupon'],

  attributes: {
    status: {
      default: 'active',
      order: 1,
      fillable: false,
      guarded: true,
      validation: {
        rule: schema.enum(['active', 'abandoned', 'converted', 'expired']) as InferredEnumValidator<'active' | 'abandoned' | 'converted' | 'expired'>,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['active', 'abandoned', 'converted', 'expired']),
    },

    totalItems: {
      default: 0,
      order: 2,
      fillable: false,
      guarded: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 20 }),
    },

    subtotal: {
      default: 0,
      order: 3,
      fillable: false,
      guarded: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      // Integer minor units, like every commerce amount: 1999 is $19.99.
      factory: (faker: Faker): number => faker.number.int({ min: 1000, max: 20000 }),
    },

    taxAmount: {
      default: 0,
      order: 4,
      fillable: false,
      guarded: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 1500 }),
    },

    discountAmount: {
      default: 0,
      order: 5,
      fillable: false,
      guarded: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 1000 }),
    },

    total: {
      default: 0,
      order: 6,
      fillable: false,
      guarded: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 1000, max: 21500 }),
    },

    expiresAt: {
      order: 7,
      fillable: true,
      validation: {
        rule: schema.timestamp().required() as TimestampValidatorType,
      },
      factory: (faker: Faker): string => {
        const date = faker.date.past()
        return date.toISOString().slice(0, 19).replace('T', ' ')
      },
    },

    currency: {
      default: 'USD',
      order: 8,
      fillable: true,
      validation: {
        rule: schema.string().max(3) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['USD', 'EUR', 'GBP', 'JPY', 'AUD']),
    },

    notes: {
      personal: true,
      order: 9,
      fillable: true,
      validation: {
        rule: schema.string().max(1000) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.lorem.sentence(),
    },

    appliedCouponId: {
      order: 10,
      fillable: false,
      guarded: true,
      validation: {
        // Optional: a cart without a coupon is the common case.
        rule: schema.string() as StringValidatorType,
      },
      // Stored and shown, never resolved: nothing redeems or joins on it yet,
      // so what it holds is left to the feature that does. No factory, so a
      // seed does not invent one (stacksjs/stacks#3002).
    },

    // The storefront's anonymous cart: the shopper's signed stacks_cart cookie
    // carries this token, checkout records its progress and the address, and
    // the order is placed from them (stacksjs/stacks#3017). A cart made any
    // other way has none of them.

    /** Bearer for an anonymous cart, so never returned by the API. No factory: a seeded cart is no shopper's. */
    sessionToken: {
      order: 11,
      unique: true,
      hidden: true,
      fillable: false,
      guarded: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
    },

    checkoutStep: {
      default: 'cart',
      order: 12,
      fillable: true,
      validation: {
        rule: schema.enum(['cart', 'shipping', 'payment', 'placed']) as InferredEnumValidator<'cart' | 'shipping' | 'payment' | 'placed'>,
      },
    },

    email: {
      personal: true,
      order: 13,
      fillable: true,
      validation: {
        rule: schema.string().email().max(255) as StringValidatorType,
      },
    },

    shippingName: {
      personal: true,
      order: 14,
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
    },

    shippingAddress: {
      personal: true,
      order: 15,
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
    },

    shippingCity: {
      personal: true,
      order: 16,
      fillable: true,
      validation: {
        rule: schema.string().max(255) as StringValidatorType,
      },
    },

    shippingState: {
      personal: true,
      order: 17,
      fillable: true,
      validation: {
        rule: schema.string().max(100) as StringValidatorType,
      },
    },

    shippingZip: {
      personal: true,
      order: 18,
      fillable: true,
      validation: {
        rule: schema.string().max(20) as StringValidatorType,
      },
    },

    /**
     * The discount code the shopper entered, as typed. Checked when it is
     * applied and again when the order is placed, since a code can expire or
     * run out in between. Matches a `Discount` code or a `Coupon` code.
     */
    discountCode: {
      order: 19,
      fillable: true,
      nullable: true,
      validation: {
        rule: schema.string().max(64) as StringValidatorType,
      },
    },

    /**
     * The `updated_at` this cart had when its abandonment was last announced
     * as `commerce:cart.abandoned`. Null, or anything but the current
     * `updated_at`, means the abandonment it is in now has not been announced.
     * Written only by `dispatchAbandonedCartRecovery()`.
     */
    recoveryAnnouncedFor: {
      order: 20,
      nullable: true,
      hidden: true,
      fillable: false,
      guarded: true,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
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

const CartModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default CartModel

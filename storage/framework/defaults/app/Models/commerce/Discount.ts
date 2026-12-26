import type { StacksModelStatic } from '@stacksjs/orm'
import type { BooleanValidatorType, InferredEnumValidator, NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

/**
 * A discount the storefront applies by itself (automatic) or when a shopper
 * enters its code.
 *
 * Coupons cover the simple case, a code worth a percentage or an amount.
 * This covers the rest of what merchants run: buy X get Y ("buy 4, get 4
 * free"), volume tiers ("5+ pairs 20% off"), free shipping, discounts limited
 * to products, variants or categories, minimums, caps and the rules for which
 * discounts combine. `commerce.discounts.price()` reads these rows and prices a
 * basket with the pure engine in `@stacksjs/commerce/discounts/engine`.
 *
 * Amounts are integer minor units of the store's currency; percentages are
 * plain numbers from 0 to 100.
 */
const definition = {
  name: 'Discount',
  table: 'discounts',
  primaryKey: 'id',
  autoIncrement: true,

  // Store configuration: no row has a per-caller owner. Writes are an
  // administrative concern gated by `middleware` (stacksjs/stacks#2375).
  ownership: false,

  traits: {
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'title', 'code', 'type', 'value', 'isActive', 'usageCount', 'startsAt', 'endsAt'],
      searchable: ['title', 'code'],
      sortable: ['createdAt', 'updatedAt', 'title', 'usageCount', 'startsAt', 'endsAt'],
      filterable: ['type', 'isActive'],
    },
    useSeeder: { count: 0 },
    useApi: {
      uri: 'discounts',
      // Store settings, not a customer's rows: `auth` alone let any signed-in
      // customer change them.
      middleware: { read: ['auth'], write: ['auth', 'role:admin'] },
    },
  },

  attributes: {
    /** What the shopper sees beside the saving: "BUY 4, GET 4 FREE | 50% OFF". */
    title: {
      order: 1,
      fillable: true,
      required: true,
      validation: { rule: schema.string().required().max(255) as StringValidatorType },
      factory: (): string => 'BUY 4, GET 4 FREE',
    },

    /** The code a shopper types. Empty makes the discount automatic. */
    code: {
      order: 2,
      fillable: true,
      unique: true,
      nullable: true,
      validation: { rule: schema.string().max(64) as StringValidatorType },
    },

    type: {
      order: 3,
      fillable: true,
      required: true,
      validation: {
        rule: schema.enum(['percentage', 'fixed_amount', 'buy_x_get_y', 'volume', 'free_shipping']).required() as InferredEnumValidator<'percentage' | 'fixed_amount' | 'buy_x_get_y' | 'volume' | 'free_shipping'>,
      },
      factory: (): string => 'percentage',
    },

    /** Whole percent off for `percentage`, minor units for `fixed_amount`. */
    value: {
      order: 4,
      fillable: true,
      default: 0,
      validation: { rule: schema.number().integer().min(0) as NumberValidatorType },
      factory: (): number => 10,
    },

    /** `product` or `order`, for percentage and fixed amounts. Empty: decided by whether a target is set. */
    scope: {
      order: 5,
      fillable: true,
      nullable: true,
      validation: { rule: schema.enum(['product', 'order']) as InferredEnumValidator<'product' | 'order'> },
    },

    /** A fixed amount off every targeted unit rather than once. */
    perItem: {
      order: 6,
      fillable: true,
      default: false,
      validation: { rule: schema.boolean() as BooleanValidatorType },
    },

    /** JSON `{ productIds, variantIds, categoryIds }`: the lines it reaches. Empty reaches every line. */
    target: {
      order: 7,
      fillable: true,
      nullable: true,
      type: 'text',
      validation: { rule: schema.string() as StringValidatorType },
    },

    buyQuantity: {
      order: 8,
      fillable: true,
      nullable: true,
      validation: { rule: schema.number().integer().min(1) as NumberValidatorType },
    },

    /** JSON target for what must be bought. Empty: `target`. */
    buyTarget: {
      order: 9,
      fillable: true,
      nullable: true,
      type: 'text',
      validation: { rule: schema.string() as StringValidatorType },
    },

    getQuantity: {
      order: 10,
      fillable: true,
      nullable: true,
      validation: { rule: schema.number().integer().min(1) as NumberValidatorType },
    },

    /** JSON target for what comes discounted. Empty: the buy target. */
    getTarget: {
      order: 11,
      fillable: true,
      nullable: true,
      type: 'text',
      validation: { rule: schema.string() as StringValidatorType },
    },

    /** Whole percent off each "get" unit: 100 is free. */
    getPercent: {
      order: 12,
      fillable: true,
      nullable: true,
      validation: { rule: schema.number().integer().min(0).max(100) as NumberValidatorType },
    },

    /** Times one order may use a buy X get Y. Empty: unlimited. */
    maxApplications: {
      order: 13,
      fillable: true,
      nullable: true,
      validation: { rule: schema.number().integer().min(1) as NumberValidatorType },
    },

    /** JSON `[{ minQuantity, percent }]` for volume tiers. */
    tiers: {
      order: 14,
      fillable: true,
      nullable: true,
      type: 'text',
      validation: { rule: schema.string() as StringValidatorType },
    },

    /** Free shipping only applies to a rate at or below this. */
    maxShipping: {
      order: 15,
      fillable: true,
      nullable: true,
      validation: { rule: schema.number().integer().min(0) as NumberValidatorType },
    },

    minimumSubtotal: {
      order: 16,
      fillable: true,
      nullable: true,
      validation: { rule: schema.number().integer().min(0) as NumberValidatorType },
    },

    minimumQuantity: {
      order: 17,
      fillable: true,
      nullable: true,
      validation: { rule: schema.number().integer().min(0) as NumberValidatorType },
    },

    /** The most it takes off one order. */
    maxAmount: {
      order: 18,
      fillable: true,
      nullable: true,
      validation: { rule: schema.number().integer().min(0) as NumberValidatorType },
    },

    combinesWithProduct: {
      order: 19,
      fillable: true,
      default: false,
      validation: { rule: schema.boolean() as BooleanValidatorType },
    },

    combinesWithOrder: {
      order: 20,
      fillable: true,
      default: false,
      validation: { rule: schema.boolean() as BooleanValidatorType },
    },

    combinesWithShipping: {
      order: 21,
      fillable: true,
      default: false,
      validation: { rule: schema.boolean() as BooleanValidatorType },
    },

    usageLimit: {
      order: 22,
      fillable: true,
      nullable: true,
      validation: { rule: schema.number().integer().min(1) as NumberValidatorType },
    },

    usageCount: {
      order: 23,
      fillable: true,
      default: 0,
      validation: { rule: schema.number().integer().min(0) as NumberValidatorType },
    },

    isActive: {
      order: 24,
      fillable: true,
      default: true,
      validation: { rule: schema.boolean() as BooleanValidatorType },
      factory: (): boolean => true,
    },

    startsAt: {
      order: 25,
      fillable: true,
      nullable: true,
      validation: { rule: schema.string() as StringValidatorType },
    },

    endsAt: {
      order: 26,
      fillable: true,
      nullable: true,
      validation: { rule: schema.string() as StringValidatorType },
    },
  },

  dashboard: {
    highlight: false,
  },
} as const

const DiscountModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default DiscountModel

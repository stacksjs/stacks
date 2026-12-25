export interface SaasOption {
  plans: {
    /**
     * The plan's stable key, what entitlements report and code compares
     * (`'free'`, `'pro'`). Defaults to the product name in snake case.
     */
    key?: string
    /** The plan an account with no subscription is on. At most one plan is free. */
    free?: boolean
    /** Days of trial a new subscription starts with. */
    trialDays?: number
    /** Meter name to allowance per period; `null` is unlimited (stacksjs/stacks#3561). */
    limits?: Record<string, number | null>
    /** Feature names the plan includes, checked with `can(owner, feature)` and `feature:<name>` middleware. */
    features?: string[]
    /** Meters billed past their limit, each with the metered price that bills it. */
    overage?: Record<string, { meter: string, priceKey: string }>
    productName: string
    description: string
    /**
     * The Stripe Tax product tax code: what kind of thing is sold, which decides
     * the rate per jurisdiction (`txcd_10103001` is software as a service for
     * business use). Without one the account's default applies.
     */
    taxCode?: string
    pricing: {
      key: string
      /**
       * Minor units. For a metered price, the amount per unit (or use `tiers`), which may be a
       * fraction of a minor unit: `0.15` is $1.50 per 1,000 units (up to 12 decimal places).
       */
      price: number
      interval?: 'day' | 'month' | 'week' | 'year' // Optional interval
      currency: string
      /**
       * Bill this price on usage: the Stripe billing meter's event name
       * (stacksjs/stacks#3560). `buddy stripe:setup` creates the meter, and
       * `reportUsage(customer, meter, quantity)` reports against it.
       */
      meter?: string
      /**
       * Put this price on a product of its own, named this, instead of the
       * plan's. Stripe prints the product's name on every invoice line, so a
       * usage price without one reads like a second charge for the plan. Plans
       * can share a name, and then share the product.
       */
      productName?: string
      /** Graduated tiers for a metered price, in minor units (fractions allowed); the last `upTo` is null. */
      tiers?: { upTo: number | null, unitAmount: number, flatAmount?: number }[]
    }[]
    /**
     * Stored on the Stripe product `buddy stripe:setup` creates, as Stripe
     * metadata: any string keys and values (a tier, a feature limit). It was
     * typed as exactly `{ createdBy, version }`, which refused every other key
     * although Stripe and the setup code pass whatever is there.
     */
    metadata?: Record<string, string>
  }[]
  /**
   * Who a plan belongs to when a request is checked against it (the
   * `feature:` middleware): the signed-in user, or their current team. A
   * request carrying an API key is always its key's owner.
   *
   * @default { owner: 'user' }
   */
  billing?: {
    owner?: 'user' | 'team'
  }
  /**
   * Keep a subscription's plan while its renewal payment is failing
   * (`past_due`) and the provider retries it, instead of dropping the account
   * to the free plan at the first failed charge. The provider ends the grace
   * by moving the subscription to `canceled` or `unpaid` when its retries run
   * out (Stripe: Billing settings, "Manage failed payments").
   *
   * @default false
   */
  pastDueEntitles?: boolean
  /**
   * Keep the `subscriptions` table in step with Stripe from webhooks: every
   * subscription, checkout and invoice event writes the subscription's current
   * state to its row, creating it for a checkout (`syncStripeSubscription`).
   * Turn off only if the app writes subscription rows itself.
   *
   * @default true
   */
  syncSubscriptions?: boolean
  /**
   * The meters a `UsageEvent` may record (stacksjs/stacks#3581). When unset,
   * the framework's five messaging meters (`contacts`, `email_sends`,
   * `sms_segments`, `ai_generations`, `storage_bytes`) plus every meter a plan
   * sets a limit for. When set, exactly these.
   */
  meters?: string[]
  webhook: {
    endpoint: string
    secret: string
  }
  currencies: string[]
  /**
   * Discounts `buddy stripe:setup` creates, each with the codes customers type.
   *
   * A coupon is found again by `id` on every run, so re-running never makes a
   * second one. Stripe coupons cannot be edited once created, so changing the
   * discount means a new `id`.
   */
  coupons: SaasCoupon[]
  /**
   * The Stripe customer portal: where a customer manages a subscription,
   * payment method and invoices. `buddy stripe:setup` keeps one configuration
   * in the account to match this, and `Payment.billingPortal()` uses it.
   */
  portal?: SaasPortal
  products: {
    name: string
    description: string
    images: string[]
  }[]
}

export type SaasConfig = Partial<SaasOption>

export interface SaasCoupon {
  /** The Stripe coupon id. Stable: it is how a re-run finds the coupon. Defaults to `code`. */
  id?: string
  /** Shown to the customer at checkout and on invoices. */
  name?: string
  /** 1 to 100. Give this or `amountOff`. */
  percentOff?: number
  /** Minor units: 500 is $5.00. Needs `currency`. */
  amountOff?: number
  currency?: string
  duration: 'once' | 'repeating' | 'forever'
  /** With `repeating`: how many months of invoices the discount covers. */
  durationInMonths?: number
  maxRedemptions?: number
  /**
   * Only these products (by `productName` from `plans`). Omit for all.
   * Stripe restricts by product, not price, so a plan that must not get the
   * discount needs a product of its own.
   */
  appliesTo?: string[]
  /** The codes customers type. Each becomes a Stripe promotion code. */
  codes?: string[]
  /** @deprecated One code; use `codes`. */
  code?: string
}

export interface SaasPortal {
  /** Shown at the top of the portal. */
  headline?: string
  /** Where "Return to" goes when a session names no return URL. */
  returnUrl?: string
  privacyPolicyUrl?: string
  termsOfServiceUrl?: string
  /** Let customers cancel. `at_period_end` keeps what they paid for until it runs out. Default `at_period_end`. */
  cancel?: false | 'at_period_end' | 'immediately'
  /** Update the card on file. Default true. */
  paymentMethodUpdate?: boolean
  /** Download past invoices. Default true. */
  invoiceHistory?: boolean
  /** Change the email on the customer. Default true. */
  emailUpdate?: boolean
  /**
   * What a customer may change about themselves: `address` and `tax_id` are
   * what a business needs for a tax invoice. Replaces `emailUpdate` when set;
   * an empty list turns customer updates off.
   */
  customerUpdate?: Array<'email' | 'address' | 'name' | 'phone' | 'shipping' | 'tax_id'>
  /** Manage subscription changes, disable them with false, or omit to preserve Stripe's settings. */
  subscriptionUpdate?: false | SaasPortalSubscriptionUpdate
}

export interface SaasPortalSubscriptionUpdate {
  allowedUpdates: Array<'price' | 'quantity'>
  prorationBehavior: 'none' | 'create_prorations' | 'always_invoice'
  products: Array<{
    /** Stripe product ID and the prices customers may choose for it. */
    product: string
    prices: string[]
    /** Required on each product whose seat count customers may change. */
    adjustableQuantity?: { minimum: number, maximum: number }
  }>
}

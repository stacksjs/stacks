// Main commerce module index file
import * as arrival from './arrival'
import * as auctions from './auctions'
import * as availability from './availability'
import * as cadence from './cadence'
import * as carts from './carts'
import * as catalog from './catalog'
import * as catalogImport from './imports'
import * as coupons from './coupons'
import * as customers from './customers'
import * as deliveryPins from './delivery-pins'
import * as devices from './devices'
import * as discounts from './discounts'
import * as errors from './errors'
import * as geo from './geo'
import * as giftCards from './gift-cards'
import * as hours from './hours'
import * as licensing from './licensing'
import * as marketplacePricing from './marketplace-pricing'
import * as modifiers from './modifiers'
import * as money from './money'
import * as orders from './orders'
import * as payments from './payments'
import * as products from './products'
import * as promo from './promo'
import * as register from './register'
import * as releases from './releases'
import * as receipts from './receipts'
import * as shippings from './shippings'
import * as splits from './splits'
import * as tax from './tax'
import * as upsells from './upsells'
import * as waitlists from './waitlists'
import * as restaurant from './waitlists/restaurant'

type ArrivalModule = typeof arrival
type AuctionsModule = typeof auctions
type AvailabilityModule = typeof availability
type CadenceModule = typeof cadence
type CartsModule = typeof carts
type CatalogModule = typeof catalog
type DeliveryPinsModule = typeof deliveryPins
type GeoModule = typeof geo
type HoursModule = typeof hours
type MarketplacePricingModule = typeof marketplacePricing
type ModifiersModule = typeof modifiers
type PromoModule = typeof promo
type RegisterModule = typeof register
type ReleasesModule = typeof releases
type SplitsModule = typeof splits
type CouponsModule = typeof coupons
type CustomersModule = typeof customers
type ErrorsModule = typeof errors
type ShippingsModule = typeof shippings
type GiftCardsModule = typeof giftCards
type LicensingModule = typeof licensing
type OrdersModule = typeof orders
type PaymentsModule = typeof payments
type ProductsModule = typeof products
type RestaurantModule = typeof restaurant
type TaxModule = typeof tax
type WaitlistsModule = typeof waitlists
type DevicesModule = typeof devices
type DiscountsModule = typeof discounts
type UpsellsModule = typeof upsells
type ReceiptsModule = typeof receipts

export interface CommerceNamespace {
  /** Delivery and pickup ETA arrival windows. */
  arrival: ArrivalModule
  /** Benefit auctions: lots, proxy bidding, anti-snipe, pledges, settlement. */
  auctions: AuctionsModule
  /** Scheduled catalog and menu daypart availability windows. */
  availability: AvailabilityModule
  /** Recurring subscription and delivery cadence calendars with DST-safe billing resume. */
  cadence: CadenceModule
  /** Shopping carts: the pre-order basket a customer builds before checkout. */
  carts: CartsModule
  /** A catalog's order (category, name, sizes small to large), search and low stock. */
  catalog: CatalogModule
  coupons: CouponsModule
  customers: CustomersModule
  /** Verified anchor-bounded last-mile delivery pins. */
  deliveryPins: DeliveryPinsModule
  /** Automatic and code discounts: buy X get Y, volume tiers, free shipping, combinations. */
  discounts: DiscountsModule
  errors: ErrorsModule
  /** Local commerce geospatial proximity, bounding boxes, and distance formatting. */
  geo: GeoModule
  giftCards: GiftCardsModule
  /** Timezone-aware store opening hours, overnight shifts, and wait labels. */
  hours: HoursModule
  /** Software licenses: issuing from payments, device activations, team seats, signed offline tokens. */
  licensing: LicensingModule
  /** Multi-party marketplace order pricing, distance delivery fees, and ledger shares. */
  marketplace: MarketplacePricingModule
  /** Product modifier groups, selection rules, and configured cart line pricing. */
  modifiers: ModifiersModule
  orders: OrdersModule
  payments: PaymentsModule
  products: ProductsModule
  /** Promo code normalization and pure eligibility evaluation. */
  promo: PromoModule
  /** A point-of-sale register's basket, held against the stock on the shelf. */
  register: RegisterModule
  /** When each part of a digital product opens for a buyer: all at once, a drip, or a schedule. */
  releases: ReleasesModule
  restaurant: RestaurantModule
  shippings: ShippingsModule
  /** Exact integer bill splitting, weighted cent allocation, and order-stable refund shares. */
  splits: SplitsModule
  tax: TaxModule
  /** Post-purchase offers: discounted, one-time additions to an order just placed. */
  upsells: UpsellsModule
  waitlists: WaitlistsModule
  devices: DevicesModule
  receipts: ReceiptsModule
}

export const commerce: CommerceNamespace = {
  arrival,
  auctions,
  availability,
  cadence,
  carts,
  catalog,
  coupons,
  customers,
  deliveryPins,
  devices,
  discounts,
  errors,
  geo,
  giftCards,
  hours,
  licensing,
  marketplace: marketplacePricing,
  modifiers,
  orders,
  payments,
  products,
  promo,
  receipts,
  register,
  releases,
  restaurant,
  shippings,
  splits,
  tax,
  upsells,
  waitlists,
}

export default commerce

// Catalog import (Shopify, WooCommerce) is a tool rather than a store module,
// so it is exported beside the namespace rather than inside it.
export {
  arrival,
  auctions,
  availability,
  cadence,
  carts,
  catalog,
  catalogImport,
  coupons,
  customers,
  deliveryPins,
  devices,
  discounts,
  errors,
  geo,
  giftCards,
  hours,
  marketplacePricing,
  modifiers,
  money,
  orders,
  payments,
  products,
  promo,
  receipts,
  register,
  releases,
  restaurant,
  shippings,
  splits,
  tax,
  upsells,
  waitlists,
}

// Money conversion at the display and input boundary: stored amounts are
// integer minor units everywhere (stacksjs/stacks#2851). Browser code imports
// the same functions from `@stacksjs/commerce/money`, which pulls in nothing else.
export {
  currencyExponent,
  decimalToMinor,
  formatCurrency,
  formatMinor,
  minorToDecimal,
  minorToInput,
  minorToMajor,
  moneyInputError,
  moneyInputStep,
  parseMoneyInput,
  PriceFormatError,
} from './money'
export type { MoneyInputOptions } from './money'

// Itemised sales tax on an amount: pure, so a register shows it before it
// charges. Browser code imports it from `@stacksjs/commerce/sales-tax`.
export { breakdownFor, multiplierOf } from './sales-tax'
export type { TaxRateRow } from './sales-tax'

export { restockedQuantity } from './inventory'
export { receiptLinesText, type ReceiptTextLine } from './receipt-text'
export { parseSalesTaxSetup, parseTaxRateWriteData } from './tax-input'
export type { SalesTaxSetup, SalesTaxInputOptions } from './tax-input'

// Marketplace pricing, bill splits, ETA arrival windows, local geo, hours, and promo eligibility.
export {
  calculateDistanceDeliveryFee,
  calculatePromoDiscount,
  DEFAULT_DELIVERY_FEE_SCHEDULE,
  DEFAULT_PRIORITY_FEE_CENTS,
  marketplaceLineTotalCents,
  orderLedgerShares,
  priceMarketplaceOrder,
} from './marketplace-pricing'
export type {
  DeliveryFeeSchedule,
  MarketplaceDiscount,
  MarketplacePricing,
  MarketplacePricingInput,
  OrderLedgerShare,
  PricedLine,
  PricedModifier,
} from './marketplace-pricing'
export { allocateByWeight, allocateSequentialShares, splitEvenly } from './splits'
export {
  arrivalWindow,
  DEFAULT_RIDE_MINUTES,
  firstEstimateMinutes,
  parseOrderInstant,
} from './arrival'
export type { ArrivalInput, ArrivalWindow, ArrivalWindowOptions, RideMinutesConfig } from './arrival'
export { boundingBox, distanceInMeters, formatDistance, isWithinRadius } from './geo'
export type { BoundingBox, Coordinates } from './geo'
export {
  formatMinuteOfDay,
  localTime,
  MINUTES_PER_DAY,
  openMinutesRemaining,
  openStatus,
  overnightClose,
  waitLabel,
} from './hours'
export type { LocalClockTime, OpeningInterval, OpenState, OpenStatus } from './hours'
export { evaluatePromoEligibility, normalizePromoCode } from './promo'
export type { PromoCodeRecord, PromoEvaluation, PromoRejectionReason } from './promo'
export {
  decodeAvailabilityWindows,
  evaluateCatalogAvailability,
  isAvailableAt,
  parseAvailabilityWindows,
} from './availability'
export type {
  AvailabilityClock,
  AvailabilityScheduleRow,
  AvailabilityWindow,
  CatalogAvailabilityIndex,
} from './availability'
export {
  encodeStoredPins,
  parseStoredPins,
  PIN_RANGE_METERS,
  readDeliveryPins,
} from './delivery-pins'
export type { DeliveryPinPoint, DeliveryPins } from './delivery-pins'
export {
  addCalendarDays,
  localMidnightUnixSeconds,
  nextCadenceDate,
  nextWeekday,
  nextWeekdayAfter,
  zonedCalendarDate,
} from './cadence'
export type { FulfillmentCadence, ZonedCalendarDate } from './cadence'
export {
  buildConfiguredLine,
  configuredLineCents,
  configuredSelectionCents,
  defaultModifierChoices,
  firstUnansweredModifierGroup,
  indexCatalogItems,
  parseMoneyTextToCents,
  toggleModifierChoice,
} from './modifiers'
export type {
  CatalogItem,
  CatalogSection,
  ConfiguredLine,
  ItemConfiguration,
  ModifierGroup,
  ModifierOption,
} from './modifiers'

// Software licensing's shapes, for code that takes a license as an argument.
// The functions are `licensing.*`; a desktop app's agent imports the client
// half from `@stacksjs/commerce/licensing/client`, which pulls in none of this.
export { licensing }
export type {
  ActivateLicenseResult,
  CheckLicenseResult,
  License,
  LicenseDeviceSummary,
  LicenseSeatSummary,
  LicenseStandingSummary,
  LicenseStatus,
  LicensingOptions,
} from './licensing/service'
export type { LicensePublicKeys, LicenseSigningKey, LicenseSigningKeypair, LicenseTier, LicenseTokenPayload } from './licensing/token'

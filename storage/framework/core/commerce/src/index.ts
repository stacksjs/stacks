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
import * as dispatch from './dispatch'
import * as errors from './errors'
import * as geo from './geo'
import * as giftCards from './gift-cards'
import * as hours from './hours'
import * as issues from './issues'
import * as kitchenStatus from './kitchen-status'
import * as licensing from './licensing'
import * as loyalty from './loyalty'
import * as marketplacePricing from './marketplace-pricing'
import * as menuImport from './menu-import'
import * as modifiers from './modifiers'
import * as money from './money'
import * as multiCart from './multi-cart'
import * as orders from './orders'
import * as payments from './payments'
import * as products from './products'
import * as promo from './promo'
import * as ranking from './ranking'
import * as register from './register'
import * as releases from './releases'
import * as receipts from './receipts'
import * as reservations from './reservations'
import * as shippings from './shippings'
import * as splits from './splits'
import * as surplus from './surplus'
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
type MultiCartModule = typeof multiCart
type PromoModule = typeof promo
type RegisterModule = typeof register
type ReleasesModule = typeof releases
type ReservationsModule = typeof reservations
type SplitsModule = typeof splits
type SurplusModule = typeof surplus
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
type DispatchModule = typeof dispatch
type IssuesModule = typeof issues
type KitchenStatusModule = typeof kitchenStatus
type LoyaltyModule = typeof loyalty
type MenuImportModule = typeof menuImport
type RankingModule = typeof ranking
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
  /** Predictive courier dispatch, route-aware order batching, chaining, and upfront offer summaries. */
  dispatch: DispatchModule
  errors: ErrorsModule
  /** Local commerce geospatial proximity, bounding boxes, and distance formatting. */
  geo: GeoModule
  giftCards: GiftCardsModule
  /** Timezone-aware store opening hours, overnight shifts, and wait labels. */
  hours: HoursModule
  /** Self-serve post-order issue resolution, partial line-item refunds, and substitution deltas. */
  issues: IssuesModule
  /** Kitchen operational controls: busy mode, pause windows, and alert escalation. */
  kitchenStatus: KitchenStatusModule
  /** Software licenses: issuing from payments, device activations, team seats, signed offline tokens. */
  licensing: LicensingModule
  /** Merchant punch cards, transparent co-op membership passes, and dual-sided referral rewards. */
  loyalty: LoyaltyModule
  /** Multi-party marketplace order pricing, distance delivery fees, and ledger shares. */
  marketplace: MarketplacePricingModule
  /** Homegrown structured menu text parser for rapid merchant onboarding. */
  menuImport: MenuImportModule
  /** Product modifier groups, selection rules, and configured cart line pricing. */
  modifiers: ModifiersModule
  /** Multi-merchant active cart summaries and next-open store status formatting. */
  multiCart: MultiCartModule
  orders: OrdersModule
  payments: PaymentsModule
  products: ProductsModule
  /** Promo code normalization and pure eligibility evaluation. */
  promo: PromoModule
  /** Bayesian rating smoothing, discovery relevance scoring, and dish sentiment aggregation. */
  ranking: RankingModule
  /** A point-of-sale register's basket, held against the stock on the shelf. */
  register: RegisterModule
  /** When each part of a digital product opens for a buyer: all at once, a drip, or a schedule. */
  releases: ReleasesModule
  /** Dine-out table reservation slots, cashback offers, and structured dining metadata. */
  reservations: ReservationsModule
  restaurant: RestaurantModule
  shippings: ShippingsModule
  /** Exact integer bill splitting, weighted cent allocation, and order-stable refund shares. */
  splits: SplitsModule
  /** Surplus rescue bags ("Too Good To Go" pricing & pickup window helpers). */
  surplus: SurplusModule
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
  dispatch,
  errors,
  geo,
  giftCards,
  hours,
  issues,
  kitchenStatus,
  licensing,
  loyalty,
  marketplace: marketplacePricing,
  menuImport,
  modifiers,
  multiCart,
  orders,
  payments,
  products,
  promo,
  ranking,
  receipts,
  register,
  releases,
  reservations,
  restaurant,
  shippings,
  splits,
  surplus,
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
  dispatch,
  errors,
  geo,
  giftCards,
  hours,
  issues,
  kitchenStatus,
  loyalty,
  marketplacePricing,
  menuImport,
  modifiers,
  money,
  multiCart,
  orders,
  payments,
  products,
  promo,
  ranking,
  receipts,
  register,
  releases,
  reservations,
  restaurant,
  shippings,
  splits,
  surplus,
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
  formatCentsHint,
  formatCurrency,
  formatMinor,
  minorToDecimal,
  minorToInput,
  minorToMajor,
  moneyInputError,
  moneyInputStep,
  parseMoneyInput,
  PriceFormatError,
  sumMinorByCurrency,
} from './money'
export type { CurrencyTotal, MoneyInputOptions } from './money'

// Itemised sales tax on an amount: pure, so a register shows it before it
// charges. Browser code imports it from `@stacksjs/commerce/sales-tax`.
export { breakdownFor, matchTaxRates, multiplierOf } from './sales-tax'
export type { BreakdownOptions, TaxBreakdown, TaxComponent, TaxRateRow } from './sales-tax'

export { restockedQuantity } from './inventory'
export {
  availableStock,
  confirmInventoryHold,
  createDatabaseInventoryHoldStore,
  createMemoryInventoryHoldStore,
  getInventoryHoldStore,
  INVENTORY_HOLDS_SCHEMA_SQL,
  releaseExpiredHolds,
  releaseInventoryHold,
  reserveInventory,
  setInventoryHoldStore,
} from './inventory-holds'
export type {
  ConfirmInventoryHoldFailureReason,
  ConfirmInventoryHoldOptions,
  ConfirmInventoryHoldResult,
  InventoryHold,
  InventoryHoldOptions,
  InventoryHoldStatus,
  InventoryHoldStore,
  MemoryInventoryHoldStore,
  PhysicalStockLevel,
  ReleaseExpiredHoldsResult,
  ReleaseInventoryHoldFailureReason,
  ReleaseInventoryHoldResult,
  ReserveInventoryFailureReason,
  ReserveInventoryInput,
  ReserveInventoryResult,
} from './inventory-holds'
export { InvalidOrderTransitionError } from './orders/events'
export type { OrderStatus } from './orders/events'
export { RefundIncompleteError, RefundNotMadeError, refundOrder, REFUNDS_SCHEMA_SQL, RefundUnconfirmedError, resolveRefund, retryUnconfirmedRefunds } from './orders/refund'
export type {
  RefundOrderInput,
  RefundOrderResult,
  RefundPart,
  RefundPaymentContext,
  RefundPaymentResponse,
  RefundRestockItem,
} from './orders/refund'
export { refundWith } from './orders/refund-with'
export { cleanupAbandonedCarts } from './orders/guards'
export type { CleanupAbandonedCartsOptions, CleanupAbandonedCartsResult } from './orders/guards'
export {
  CartRecoveryNotMigratedError,
  createCartRecoveryToken,
  dispatchAbandonedCartRecovery,
  findRecoverableCarts,
  verifyCartRecoveryToken,
} from './orders/abandoned-cart'
export type {
  AbandonedCartDispatchResult,
  CartRecoveryTokenVerification,
  DispatchAbandonedCartRecoveryOptions,
  FindRecoverableCartsOptions,
  RecoverableCart,
  RecoverableCartDispatchPayload,
} from './orders/abandoned-cart'
export {
  calculateReceiptsSummary,
  downloadReceipts,
  exportReceipts,
  exportReceiptsToCsv,
  exportReceiptsToJson,
  prepareReceiptsForExport,
  sanitizeCsvCell,
  storeReceiptsExport,
} from './receipts/export'
export type {
  ExportedReceipt,
  ReceiptExportOptions,
  ReceiptExportSummary,
  ReceiptJsonExportPayload,
} from './receipts/export'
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
  applyModifierPreset,
  buildConfiguredLine,
  classifyModifierGroupLayout,
  configuredLineCents,
  configuredSelectionCents,
  defaultModifierChoices,
  evaluateMenuPhotoReward,
  firstUnansweredModifierGroup,
  formatPopularPresetCount,
  indexCatalogItems,
  modifierGroupProgress,
  parseMoneyTextToCents,
  rankPopularModifierPresets,
  selectCrossSellGroups,
  toggleModifierChoice,
} from './modifiers'
export type {
  CatalogItem,
  CatalogSection,
  ConfiguredLine,
  CrossSellGroups,
  ItemConfiguration,
  MenuPhotoRewardEvaluation,
  ModifierGroup,
  ModifierGroupLayout,
  ModifierGroupProgress,
  ModifierOption,
  PopularModifierPreset,
} from './modifiers'
export {
  DEFAULT_CART_MAX_AGE_MS,
  formatStoreNextAvailable,
  summarizeCartLines,
  summarizeMerchantCarts,
  totalCartItemCount,
} from './multi-cart'
export type {
  MerchantCartLine,
  MerchantCartSnapshot,
  MerchantCartSummary,
  SummarizeCartsOptions,
} from './multi-cart'
export {
  buildReservationQuery,
  evaluateReservationCashback,
  filterUpcomingReservations,
  formatReservationTime,
  generateReservationSlots,
  parseReservationQuery,
  priceRangeForTier,
  resolveDiningMetadata,
  validateReservationRequest,
} from './reservations'
export type {
  DiningMetadata,
  DiningMetadataInput,
  ReservationCashbackOffer,
  ReservationLinkState,
  ReservationRequestInput,
  ReservationSlot,
  ReservationSlotInput,
  ReservationValidationResult,
} from './reservations'
export {
  aggregateDishSentiment,
  bayesianRating,
  evaluateLocalsSeal,
  scoreDiscoveryCandidate,
} from './ranking'
export type {
  BayesianRatingOptions,
  DiscoveryRankingCandidate,
  DiscoveryRankingWeights,
  DishRatingInput,
  DishSentimentSummary,
  LocalsSealInput,
  LocalsSealPolicy,
  LocalsSealResult,
} from './ranking'
export {
  buildCourierOfferSummary,
  calculatePeakIncentiveCents,
  evaluateBatchEligibility,
  isEligibleForChaining,
  predictiveDispatchDelaySeconds,
} from './dispatch'
export type {
  ActiveDeliveryStop,
  BatchCandidate,
  BatchEligibilityOptions,
  BatchEligibilityResult,
  CourierOfferSummary,
  CourierOfferSummaryInput,
  PredictiveDispatchInput,
} from './dispatch'
export {
  calculateLineItemRefund,
  calculateSubstitutionDelta,
  evaluateBuyerIssueRisk,
  faultPartyForIssue,
} from './issues'
export type {
  AffectedOrderLine,
  BuyerIssueHistory,
  BuyerIssueRiskAssessment,
  IssueFaultParty,
  OrderIssueCategory,
  PartialRefundCalculation,
  PartialRefundInput,
} from './issues'
export {
  evaluateMembershipPass,
  evaluateMerchantReferral,
  evaluatePunchCard,
  evaluateReferralReward,
} from './loyalty'
export type {
  MembershipPassAdjustment,
  MembershipPassBenefits,
  MembershipPassEvaluationInput,
  MerchantReferralConfig,
  MerchantReferralDisqualificationReason,
  MerchantReferralEvaluation,
  MerchantReferralInput,
  PunchCardEvaluation,
  PunchCardState,
  ReferralIneligibilityReason,
  ReferralRewardConfig,
  ReferralRewardEvaluation,
  ReferralRewardInput,
} from './loyalty'
export {
  evaluateSurplusBag,
  isPickupWindowExpired,
  parsePickupMinutes,
} from './surplus'
export type {
  SurplusBagDraft,
  SurplusBagPolicy,
  SurplusBagValidation,
} from './surplus'
export {
  evaluateKitchenTiming,
  isKitchenPaused,
  pauseUntilForMinutes,
  shouldEscalateUnacknowledgedOrder,
} from './kitchen-status'
export type {
  EffectiveKitchenTiming,
  EvaluateKitchenTimingOptions,
  KitchenBusyLevel,
  KitchenStatusSnapshot,
  UnacknowledgedOrderEscalationInput,
  UnacknowledgedOrderEscalationResult,
} from './kitchen-status'
export { parseRawMenuText } from './menu-import'
export type {
  ParsedMenuDocument,
  ParsedMenuItem,
  ParsedMenuSection,
} from './menu-import'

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

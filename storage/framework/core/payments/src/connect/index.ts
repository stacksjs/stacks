/**
 * Stripe Connect
 *
 * Marketplace payments: onboard merchants as connected accounts, charge the
 * customer on the platform while settling to the merchant, move money between
 * the two, and follow what Stripe pays out.
 *
 * Everything here is additive - an app that charges for itself never touches
 * it, and the `stripe` client stays lazily resolved, so importing
 * `@stacksjs/payments` still costs nothing when Stripe is not installed.
 */

export * from './account'
export * from './charge'
export * from './destination'
export * from './direct'
export * from './financials'
export * from './invoice-fee'
export * from './invoice-collection'
export * from './invoice-price'
export * from './invoice-purchase'
export * from './invoice-credit'
export * from './tax'
export * from './invoice-tax'
export * from './payout'
export * from './refund'
export * from './subscription'
export * from './transfer'
export * from './webhook'

import { manageConnectedAccount } from './account'
import { manageDestinationCharge } from './charge'
import { asAccount, connectedCustomer, directCheckout, directCheckoutPaymentData, directCheckoutSubscriptionData, directPaymentIntentParams, directSubscriptionParams, manageDirectSubscription } from './direct'
import { checkoutLineItemsTotal, destinationCheckoutPaymentData, destinationCheckoutSubscriptionData, destinationFeeCents, destinationFeePercent, destinationPaymentIntentParams, destinationSubscriptionParams, splitFee } from './destination'
import { managePayout } from './payout'
import { directChargeFeeAmounts, directChargeFinancials } from './financials'
import { prepareDirectInvoiceFee } from './invoice-fee'
import { collectDirectInvoice } from './invoice-collection'
import { ensureDirectInvoicePrice } from './invoice-price'
import { completeDirectInvoicePurchase, directInvoicePurchaseMetadata } from './invoice-purchase'
import { creditDirectInvoiceRefund } from './invoice-credit'
import { directInvoiceTaxFinancials } from './invoice-tax'
import { connectRefund, connectRefundParams, isDestinationCharge } from './refund'
import { manageDestinationSubscription } from './subscription'
import { manageTransfer } from './transfer'
import { manageConnectWebhook } from './webhook'

export interface ConnectFacade {
  createAccount: typeof manageConnectedAccount.createConnectedAccount
  createTestAccount: typeof manageConnectedAccount.createTestConnectedAccount
  onboardingLink: typeof manageConnectedAccount.accountOnboardingLink
  accountStatus: typeof manageConnectedAccount.accountStatus
  retrieveAccount: typeof manageConnectedAccount.retrieveConnectedAccount
  destinationCharge: typeof manageDestinationCharge.destinationCharge
  applicationFeeFor: typeof manageDestinationCharge.applicationFeeFor
  feeCents: typeof destinationFeeCents
  feePercent: typeof destinationFeePercent
  paymentIntentParams: typeof destinationPaymentIntentParams
  checkoutPaymentData: typeof destinationCheckoutPaymentData
  checkoutSubscriptionData: typeof destinationCheckoutSubscriptionData
  subscriptionParams: typeof destinationSubscriptionParams
  lineItemsTotal: typeof checkoutLineItemsTotal
  splitFee: typeof splitFee
  asAccount: typeof asAccount
  customer: typeof connectedCustomer
  directCheckout: typeof directCheckout
  directChargeFinancials: typeof directChargeFinancials
  directChargeFeeAmounts: typeof directChargeFeeAmounts
  prepareDirectInvoiceFee: typeof prepareDirectInvoiceFee
  collectDirectInvoice: typeof collectDirectInvoice
  ensureDirectInvoicePrice: typeof ensureDirectInvoicePrice
  directInvoicePurchaseMetadata: typeof directInvoicePurchaseMetadata
  completeDirectInvoicePurchase: typeof completeDirectInvoicePurchase
  creditDirectInvoiceRefund: typeof creditDirectInvoiceRefund
  directInvoiceTaxFinancials: typeof directInvoiceTaxFinancials
  directPaymentIntentParams: typeof directPaymentIntentParams
  directCheckoutPaymentData: typeof directCheckoutPaymentData
  directCheckoutSubscriptionData: typeof directCheckoutSubscriptionData
  directSubscriptionParams: typeof directSubscriptionParams
  directSubscriptionCheckout: typeof manageDirectSubscription.checkout
  refund: typeof connectRefund
  refundParams: typeof connectRefundParams
  isDestinationCharge: typeof isDestinationCharge
  subscriptionCheckout: typeof manageDestinationSubscription.checkout
  subscriptionFeePercent: typeof manageDestinationSubscription.feePercentFor
  subscriptionDestination: typeof manageDestinationSubscription.destinationOf
  createTransfer: typeof manageTransfer.createTransfer
  reverseTransfer: typeof manageTransfer.reverseTransfer
  listTransfers: typeof manageTransfer.listTransfers
  retrieveTransfer: typeof manageTransfer.retrieveTransfer
  listPayouts: typeof managePayout.listPayouts
  retrievePayout: typeof managePayout.retrievePayout
  accountBalance: typeof managePayout.accountBalance
  onAccount: typeof manageConnectWebhook.onAccount
  onPayout: typeof manageConnectWebhook.onPayout
  getAccount: typeof manageConnectWebhook.getAccount
  getPayout: typeof manageConnectWebhook.getPayout
  getConnectedAccountId: typeof manageConnectWebhook.getConnectedAccountId
  account: typeof manageConnectedAccount
  charge: typeof manageDestinationCharge
  subscription: typeof manageDestinationSubscription
  directSubscription: typeof manageDirectSubscription
  transfer: typeof manageTransfer
  payout: typeof managePayout
}

/**
 * Grouped Connect surface, reached as `Payment.connect.*`.
 */
export const connect: ConnectFacade = {
  // Accounts
  createAccount: manageConnectedAccount.createConnectedAccount,
  createTestAccount: manageConnectedAccount.createTestConnectedAccount,
  onboardingLink: manageConnectedAccount.accountOnboardingLink,
  accountStatus: manageConnectedAccount.accountStatus,
  retrieveAccount: manageConnectedAccount.retrieveConnectedAccount,

  // Charges
  destinationCharge: manageDestinationCharge.destinationCharge,
  applicationFeeFor: manageDestinationCharge.applicationFeeFor,

  // Destination-charge params, pure (spread into the Stripe call you build)
  feeCents: destinationFeeCents,
  feePercent: destinationFeePercent,
  paymentIntentParams: destinationPaymentIntentParams,
  checkoutPaymentData: destinationCheckoutPaymentData,
  checkoutSubscriptionData: destinationCheckoutSubscriptionData,
  subscriptionParams: destinationSubscriptionParams,
  lineItemsTotal: checkoutLineItemsTotal,
  splitFee,

  // Direct charges: the sale on the merchant's own account, the platform's
  // cut an application fee (Stripe's Managed Risk). `asAccount(id)` makes any
  // Stripe call as the account.
  asAccount,
  customer: connectedCustomer,
  directCheckout,
  directChargeFinancials,
  directChargeFeeAmounts,
  prepareDirectInvoiceFee,
  collectDirectInvoice,
  ensureDirectInvoicePrice,
  directInvoicePurchaseMetadata,
  completeDirectInvoicePurchase,
  creditDirectInvoiceRefund,
  directInvoiceTaxFinancials,
  directPaymentIntentParams,
  directCheckoutPaymentData,
  directCheckoutSubscriptionData,
  directSubscriptionParams,
  directSubscriptionCheckout: manageDirectSubscription.checkout,

  // Refunds that reverse the merchant's transfer and the platform's fee
  refund: connectRefund,
  refundParams: connectRefundParams,
  isDestinationCharge,

  // Subscriptions (billed on the platform, each invoice settled to the merchant)
  subscriptionCheckout: manageDestinationSubscription.checkout,
  subscriptionFeePercent: manageDestinationSubscription.feePercentFor,
  subscriptionDestination: manageDestinationSubscription.destinationOf,

  // Transfers
  createTransfer: manageTransfer.createTransfer,
  reverseTransfer: manageTransfer.reverseTransfer,
  listTransfers: manageTransfer.listTransfers,
  retrieveTransfer: manageTransfer.retrieveTransfer,

  // Payouts (as the connected account)
  listPayouts: managePayout.listPayouts,
  retrievePayout: managePayout.retrievePayout,
  accountBalance: managePayout.accountBalance,

  // Webhooks
  onAccount: manageConnectWebhook.onAccount,
  onPayout: manageConnectWebhook.onPayout,
  getAccount: manageConnectWebhook.getAccount,
  getPayout: manageConnectWebhook.getPayout,
  getConnectedAccountId: manageConnectWebhook.getConnectedAccountId,

  // Low-level access
  account: manageConnectedAccount,
  charge: manageDestinationCharge,
  subscription: manageDestinationSubscription,
  directSubscription: manageDirectSubscription,
  transfer: manageTransfer,
  payout: managePayout,
}

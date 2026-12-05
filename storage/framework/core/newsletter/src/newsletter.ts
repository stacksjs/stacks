import {
  ingestNewsletterWebhook,
  parseMailgunWebhook,
  parseSendGridEvents,
  parseSesNotification,
  recordBounce,
  recordComplaint,
} from './bounces'
import {
  allocateCampaignRecipients,
  assignCampaignVariant,
  campaigns,
  campaignStats,
  pauseCampaign,
  recordCampaignClick,
  recordCampaignOpen,
  resumeCampaign,
} from './campaigns'
import { lists } from './lists'
import { resolveCampaignRecipients } from './segments'
import {
  confirm,
  sendConfirmationEmail,
  signConfirmationToken,
  subscribe,
  unsubscribe,
  unsubscribeAll,
  verifyConfirmationToken,
} from './subscriptions'

/**
 * Top-level Newsletter facade.
 *
 * Keeps the import surface tiny — most call sites only need
 * `newsletter.subscribe()` or `newsletter.campaigns.sendNow()`.
 */

export const newsletter: {
  lists: typeof lists
  campaigns: typeof campaigns
  subscribe: typeof subscribe
  confirm: typeof confirm
  unsubscribe: typeof unsubscribe
  unsubscribeAll: typeof unsubscribeAll
  recordBounce: typeof recordBounce
  recordComplaint: typeof recordComplaint
  ingestWebhook: typeof ingestNewsletterWebhook
  signConfirmationToken: typeof signConfirmationToken
  verifyConfirmationToken: typeof verifyConfirmationToken
  sendConfirmationEmail: typeof sendConfirmationEmail
  resolveRecipients: typeof resolveCampaignRecipients
  pauseCampaign: typeof pauseCampaign
  resumeCampaign: typeof resumeCampaign
  recordOpen: typeof recordCampaignOpen
  recordClick: typeof recordCampaignClick
  campaignStats: typeof campaignStats
  assignVariant: typeof assignCampaignVariant
  allocateRecipients: typeof allocateCampaignRecipients
} = {
  lists,
  campaigns,
  subscribe,
  confirm,
  unsubscribe,
  unsubscribeAll,
  recordBounce,
  recordComplaint,
  ingestWebhook: ingestNewsletterWebhook,
  signConfirmationToken,
  verifyConfirmationToken,
  sendConfirmationEmail,
  resolveRecipients: resolveCampaignRecipients,
  pauseCampaign,
  resumeCampaign,
  recordOpen: recordCampaignOpen,
  recordClick: recordCampaignClick,
  campaignStats,
  assignVariant: assignCampaignVariant,
  allocateRecipients: allocateCampaignRecipients,
}

export {
  allocateCampaignRecipients,
  assignCampaignVariant,
  campaigns,
  campaignStats,
  confirm,
  ingestNewsletterWebhook,
  lists,
  parseMailgunWebhook,
  parseSendGridEvents,
  parseSesNotification,
  pauseCampaign,
  recordBounce,
  recordCampaignClick,
  recordCampaignOpen,
  recordComplaint,
  resolveCampaignRecipients,
  resumeCampaign,
  sendConfirmationEmail,
  signConfirmationToken,
  subscribe,
  unsubscribe,
  unsubscribeAll,
  verifyConfirmationToken,
}

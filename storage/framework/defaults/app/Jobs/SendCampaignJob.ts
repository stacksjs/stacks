import { config } from '@stacksjs/config'
import { db } from '@stacksjs/database/runtime'
import { mail, template } from '@stacksjs/email'
import { log } from '@stacksjs/logging'
import { buildUnsubscribeHeaders, campaigns, shouldRunScheduledCampaign } from '@stacksjs/newsletter'
import { Campaign, CampaignSend, EmailList } from '@stacksjs/orm'
import { Job } from '@stacksjs/queue'
import { bundleRouteUrl } from '@stacksjs/router'

/**
 * Newsletter campaign dispatcher.
 *
 * Loads the campaign + its target list, resolves eligible recipients through
 * `campaigns.recipients()` (honoring segments, exclusion lists/tags, global
 * suppressions, and deterministic A/B variant allocation), renders each
 * recipient's template, attaches per-recipient `List-Unsubscribe` headers
 * (RFC 8058), and hands each envelope to `@stacksjs/email`.
 *
 * Why per-recipient sends instead of one fan-out send?  The pivot
 * UUID is the unsubscribe token — embedding it means we can't share
 * a single envelope across recipients without leaking everyone else's
 * unsubscribe URL via Bcc round-tripping. Per-recipient also lets us
 * record granular CampaignSend status rows for retries and analytics.
 *
 * Failures from a single recipient don't poison the chunk — we record
 * the error on the `CampaignSend` row and keep going. Whole-job
 * failures (e.g. "campaign not found") throw so the queue retries.
 *
 * A campaign none of whose mail went out ends as `failed`, which can be sent
 * again. A dry run renders every message and stops there: it sends nothing,
 * records nothing, and leaves the campaign a draft, ready for the real send.
 */

/** Sends that went out, whatever the provider reported about them since. */
const HANDED_OVER = ['sent', 'delivered', 'undelivered', 'bounced', 'complained']
/** Sends a (re)run must leave alone: the above, one in flight, one refused for good. */
const NOT_SENDABLE = [...HANDED_OVER, 'sending', 'suppressed']

/** Dry runs used to record their sends as sent, under this message id. */
const DRY_RUN_MESSAGE_ID = 'dry-run'

interface SendCampaignPayload {
  campaignId: number
  chunkSize?: number
  dryRun?: boolean
  scheduledAt?: string
}

export default new Job({
  name: 'SendCampaign',
  description: 'Fan a campaign out to its target list (background)',
  queue: 'campaigns',
  // Whole-campaign failures are rare; we don't want a flaky DB to
  // double-send a marketing blast. One automatic retry, then surface.
  tries: 2,
  backoff: [60],

  async handle(payload: SendCampaignPayload) {
    if (!payload?.campaignId)
      throw new Error('[SendCampaign] payload.campaignId is required')

    const campaign = await Campaign.find(payload.campaignId)
    if (!campaign)
      throw new Error(`[SendCampaign] Campaign ${payload.campaignId} not found`)

    if (campaign.status === 'sent' || campaign.status === 'cancelled' || campaign.status === 'paused') {
      log.warn(`[SendCampaign] Skipping campaign ${campaign.id} in status '${campaign.status}'`)
      return { sent: 0, skipped: true }
    }

    if (!shouldRunScheduledCampaign(campaign, payload.scheduledAt)) {
      log.warn(`[SendCampaign] Skipping obsolete schedule for campaign ${campaign.id}`)
      return { sent: 0, skipped: true }
    }

    if (!campaign.email_list_id)
      throw new Error(`[SendCampaign] Campaign ${campaign.id} has no email_list_id`)

    const list = await EmailList.find(campaign.email_list_id)
    if (!list)
      throw new Error(`[SendCampaign] EmailList ${campaign.email_list_id} not found`)
    if (list.status !== 'active')
      throw new Error(`[SendCampaign] EmailList ${campaign.email_list_id} is not active`)

    const dryRun = payload.dryRun ?? false

    // Atomic conditional claim when transitioning from a non-sending state so
    // two concurrent workers cannot both start the same scheduled/draft campaign.
    if (!dryRun && campaign.status !== 'sending') {
      const updated = await db
        .updateTable('campaigns')
        .set({ status: 'sending' })
        .where('id', '=', campaign.id)
        .where('status', '=', campaign.status)
        .executeTakeFirst()
      const affected = Number((updated as { numUpdatedRows?: number | bigint } | undefined)?.numUpdatedRows ?? 0)
      if (affected === 0) {
        log.warn(`[SendCampaign] Skipping campaign ${campaign.id}: claimed concurrently by another worker`)
        return { sent: 0, skipped: true }
      }
    }

    const appName = config.app.name || 'Stacks'
    const fromAddress = {
      name: campaign.from_name || config.email.from?.name || appName,
      address: campaign.from_address || config.email.from?.address || 'no-reply@stacksjs.com',
    }
    const unsubscribeMailbox = (config.email as { unsubscribeMailbox?: string } | undefined)?.unsubscribeMailbox

    const chunkSize = Math.max(1, payload.chunkSize ?? 50)

    // Resolve eligible recipients via `campaigns.recipients()` so audience
    // segments, exclusion lists/tags, global suppressions, and A/B test
    // variant assignments are all honored consistently.
    const recipients = await campaigns.recipients(campaign.id)

    let sent = 0
    let failed = 0

    for (let offset = 0; offset < recipients.length; offset += chunkSize) {
      const currentCampaign = await Campaign.find(campaign.id)
      if (!currentCampaign || ['cancelled', 'sent', 'paused'].includes(currentCampaign.status)) {
        log.warn(`[SendCampaign] Stopping campaign ${campaign.id} in status '${currentCampaign?.status || 'missing'}'`)
        return { sent, failed, stopped: true }
      }

      const chunk = recipients.slice(offset, offset + chunkSize)

      // Batch-fetch existing CampaignSend rows for this chunk in 1 query instead of N queries.
      const subscriberIds = chunk
        .map(r => r.subscriberId)
        .filter((id): id is number => typeof id === 'number' || typeof id === 'string')
      const existingBySubscriber = new Map<string, Awaited<ReturnType<typeof CampaignSend.create>>>()
      if (subscriberIds.length > 0) {
        const existingRows = await CampaignSend
          .where('campaign_id', campaign.id)
          .whereIn('subscriber_id', subscriberIds)
          .get()
        if (Array.isArray(existingRows)) {
          for (const row of existingRows) {
            existingBySubscriber.set(String(row.subscriber_id), row)
          }
        }
      }

      for (const recipient of chunk) {
        if (!recipient.email)
          continue

        // Skip if already sent or actively in-flight for this (campaign, subscriber).
        const existing = existingBySubscriber.get(String(recipient.subscriberId))
        if (existing && NOT_SENDABLE.includes(existing.status) && existing.provider_message_id !== DRY_RUN_MESSAGE_ID)
          continue

        const variant = recipient.variant
        const effectiveSubject = variant?.subject || campaign.subject || ''
        const effectiveTemplate = variant?.template || campaign.template || ''
        const rawText = variant?.text ?? (campaign as { text?: string | null }).text
        const effectiveText = typeof rawText === 'string' && rawText.length > 0 ? rawText : undefined

        // The pivot UUID (`recipient.token`) is the per-list unsubscribe token.
        // Both the header and the in-body link point to the same handler so
        // RFC 8058 one-click and "click the link" land in the same place.
        const unsubscribeUrl = bundleRouteUrl('email.unsubscribe', { token: recipient.token })
        const headers = buildUnsubscribeHeaders({
          url: unsubscribeUrl,
          mailto: unsubscribeMailbox,
        })

        let html: string
        let text: string | undefined
        if (typeof effectiveTemplate === 'string' && effectiveTemplate.trimStart().startsWith('<')) {
          // Raw HTML passed directly on the campaign/variant — skip template file lookup.
          html = effectiveTemplate
          text = effectiveText || undefined
        }
        else {
          try {
            const rendered = await template(effectiveTemplate as Parameters<typeof template>[0], {
              variables: {
                email: recipient.email,
                unsubscribeUrl,
                listName: list.name,
                campaignName: campaign.name,
                ...(variant ? { variantId: variant.id, variantName: variant.name } : {}),
              },
              subject: effectiveSubject,
            })
            html = rendered.html || effectiveTemplate
            text = rendered.text || effectiveText || undefined
          }
          catch {
            // Template name didn't resolve to a file — fall back to
            // treating the template string as raw HTML. Saves you from
            // having to scaffold a .stx file for one-off blasts.
            html = effectiveTemplate
            text = effectiveText || undefined
          }
        }

        if (dryRun) {
          sent++
          continue
        }

        const sendMetadata = variant
          ? JSON.stringify({ variantId: variant.id, variantName: variant.name })
          : undefined

        const sendRow = existing
          ?? (await CampaignSend.create({
            campaign_id: campaign.id,
            subscriber_id: recipient.subscriberId,
            email_list_id: campaign.email_list_id,
            recipient: recipient.email,
            idempotency_key: `campaign:${campaign.id}:subscriber:${recipient.subscriberId}`,
            status: 'queued',
            ...(sendMetadata ? { metadata: sendMetadata } : {}),
          }))

        try {
          const result = await mail.send({
            to: [recipient.email],
            from: fromAddress,
            subject: effectiveSubject,
            html,
            text,
            // `headers` is optional on EmailMessage — drivers that
            // already propagate raw headers pick this up; ones that
            // don't yet will silently drop and we lose only the
            // RFC 8058 one-click affordance. The in-body link still
            // works in every case.
            headers,
          } as Parameters<typeof mail.send>[0])

          if (result?.success === false) {
            await sendRow.update({ status: 'failed', error: result?.message ?? 'driver returned failure' })
            failed++
            continue
          }

          await sendRow.update({
            status: 'sent',
            sent_at: new Date().toISOString(),
            provider_message_id: result?.messageId ?? null,
            error: null,
          })
          sent++
        }
        catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err)
          await sendRow.update({ status: 'failed', error: message })
          failed++
        }
      }
    }

    const completedCampaign = await Campaign.find(campaign.id)
    if (!completedCampaign || ['cancelled', 'paused'].includes(completedCampaign.status)) {
      log.warn(`[SendCampaign] Not completing ${completedCampaign?.status || 'missing'} campaign ${campaign.id}`)
      return { sent, failed, stopped: true }
    }

    if (dryRun) {
      // Queueing it moved the campaign to `sending` or `scheduled`.
      if (['sending', 'scheduled'].includes(completedCampaign.status))
        await completedCampaign.update({ status: 'draft' })
      log.debug(`[SendCampaign] dry run of campaign=${campaign.id} rendered=${sent}`)
      return { sent, failed, dryRun: true }
    }

    let totalSentCount = sent
    try {
      const countRow = await db
        .selectFrom('campaign_sends')
        .select(db.fn.countAll().as('total'))
        .where('campaign_id', '=', campaign.id)
        .where('status', 'in', HANDED_OVER)
        .executeTakeFirst()
      const dbCount = Number((countRow as { total?: number | string | bigint } | undefined)?.total ?? 0)
      if (Number.isFinite(dbCount))
        totalSentCount = Math.max(sent, dbCount)
    }
    catch {
      totalSentCount = sent
    }

    if (failed > 0 && totalSentCount === 0) {
      await completedCampaign.update({ status: 'failed', sent_count: 0 })
      await log.error(`[SendCampaign] No mail of campaign ${campaign.id} went out: all ${failed} sends failed`)
      return { sent, failed }
    }

    await completedCampaign.update({
      status: 'sent',
      sent_at: new Date().toISOString(),
      sent_count: totalSentCount,
    })

    log.debug(`[SendCampaign] campaign=${campaign.id} sent=${sent} failed=${failed}`)
    return { sent, failed }
  },
})

import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { NotificationDelivery } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { dashboardRequestValue } from '../dashboard-request'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { parseDeliveryMetadata } from './notification-delivery'

type DashboardDeliveryChannel = 'email' | 'sms'

function isDashboardChannel(value: string): value is DashboardDeliveryChannel {
  return value === 'email' || value === 'sms'
}

export function sanitizeNotificationBodyPreview(body: string): string {
  const redacted = body
    .replace(/([?&](?:token|code|secret|signature|key|otp)=)[^&\s"'<>]+/gi, '$1[REDACTED]')
    .replace(/\b((?:verification|security|one-time|login|reset|otp|2fa)\s+code(?:\s+is)?[:\s]+)\d{4,10}\b/gi, '$1[REDACTED]')
  return redacted.length > 500 ? `${redacted.slice(0, 500)}...` : redacted
}

export function resolveDashboardDeliveryChannel(
  url: string,
  queryChannel?: string,
  routeChannel?: string,
): DashboardDeliveryChannel | null {
  const explicitChannel = String(queryChannel || routeChannel || '').toLowerCase()
  if (isDashboardChannel(explicitChannel))
    return explicitChannel

  const pathChannel = new URL(url, 'http://localhost').pathname.split('/').filter(Boolean).at(-1)?.toLowerCase() || ''
  return isDashboardChannel(pathChannel) ? pathChannel : null
}

export default new Action({
  name: 'Notification Delivery Index',
  description: 'Returns real email or SMS transport attempts for the dashboard.',
  method: 'GET',
  apiResponse: true,
  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const channel = resolveDashboardDeliveryChannel(
      request.url,
      dashboardRequestValue(request, 'channel'),
    )
    if (!channel)
      return response.json({ message: 'Channel must be email or sms.' }, 422)

    try {
      const records = await NotificationDelivery
        .where('channel', '=', channel)
        .orderByDesc('sent_at')
        .orderByDesc('created_at')
        .limit(500)
        .get()
      const deliveries = records.map((record) => {
        let metadata: Record<string, unknown> = {}
        try {
          metadata = parseDeliveryMetadata(
            record.get('metadata'),
            `notification delivery ${record.get('id')} metadata`,
          )
        }
        catch (error) {
          console.warn(`[dashboard/notifications] Corrupt metadata on delivery ${record.get('id')}:`, error)
        }
        return {
          id: Number(record.get('id')),
          user_id: record.get('user_id') ? Number(record.get('user_id')) : null,
          channel,
          recipient: String(record.get('recipient') || ''),
          subject: String(record.get('subject') || ''),
          body: sanitizeNotificationBodyPreview(String(record.get('body') || '')),
          status: String(record.get('status') || 'pending'),
          error: String(record.get('error') || ''),
          metadata,
          sent_at: String(record.get('sent_at') || record.get('created_at') || ''),
          created_at: String(record.get('created_at') || ''),
        }
      })

      return response.json(deliveries, {
        headers: { 'Cache-Control': 'private, no-store' },
      })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Notification deliveries could not be loaded.', 'NotificationDeliveryIndexAction')
    }
  },
})

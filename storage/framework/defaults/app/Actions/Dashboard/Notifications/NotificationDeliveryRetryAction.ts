import type { NotificationChannel } from '@stacksjs/notifications'
import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { notify } from '@stacksjs/notifications'
import { NotificationDelivery } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { parseRowId } from '../Models/model-write'
import { parseDeliveryMetadata } from './notification-delivery'

type RetryChannel = 'email' | 'sms'

function isRetryChannel(value: string): value is RetryChannel {
  return value === 'email' || value === 'sms'
}

export default new Action({
  name: 'Retry Notification Delivery',
  description: 'Retries a failed email or SMS notification using its stored payload.',
  method: 'POST',
  apiResponse: true,
  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const id = parseRowId(request.getParam('id')) ?? 0
    if (!Number.isSafeInteger(id) || id <= 0)
      return response.json({ message: 'A valid delivery ID is required.' }, 400)

    let delivery: Awaited<ReturnType<typeof NotificationDelivery.find>>
    try {
      delivery = await NotificationDelivery.find(id)
    }
    catch (error) {
      return dashboardOperationalError(error, 'Notification delivery could not be loaded.', 'NotificationDeliveryRetryAction.lookup')
    }
    if (!delivery)
      return response.json({ message: 'Notification delivery not found.' }, 404)

    const force = request.get('force') === true || request.get('force') === 'true'
    return retryDelivery(id, delivery, force, notify)
  },
})

export async function retryDelivery(
  id: number,
  delivery: { get: (key: 'status' | 'channel' | 'recipient' | 'body' | 'metadata' | 'user_id' | 'subject') => unknown },
  force: boolean,
  send: (...args: Parameters<typeof notify>) => ReturnType<typeof notify>,
): Promise<Response> {
  const status = String(delivery.get('status') || '').trim().toLowerCase()
  if (status === 'pending' && !force)
    return response.json({ message: 'This notification delivery is still pending. Pass force=true to resend intentionally.' }, 409)
  if ((status === 'sent' || status === 'delivered') && !force)
    return response.json({ message: 'This notification was already delivered. Pass force=true to resend intentionally.' }, 409)
  if (!['failed', 'sent', 'delivered', 'pending'].includes(status))
    return response.json({ message: 'The original delivery status is unknown.' }, 409)

  const channel = String(delivery.get('channel') || '').toLowerCase()
  if (!isRetryChannel(channel))
    return response.json({ message: 'Only email and SMS deliveries can be retried here.' }, 422)

  const recipientValue = String(delivery.get('recipient') || '')
  if (!recipientValue)
    return response.json({ message: 'The original delivery has no recipient.' }, 422)

  const body = delivery.get('body')
  if (typeof body !== 'string' || !body.trim())
    return response.json({ message: 'No message body was recorded for this delivery.' }, 422)

  let metadata: Record<string, unknown>
  try {
    metadata = parseDeliveryMetadata(
      delivery.get('metadata'),
      `notification delivery ${id} metadata`,
    )
  }
  catch {
    return response.json({ message: 'The original delivery metadata is corrupt.' }, 422)
  }

  let results: Awaited<ReturnType<typeof notify>>
  try {
    const channels: NotificationChannel[] = [channel]
    results = await send(
      {
        userId: delivery.get('user_id') ? Number(delivery.get('user_id')) : undefined,
        ...(channel === 'email' ? { email: recipientValue } : { phone: recipientValue }),
      },
      {
        subject: String(delivery.get('subject') || ''),
        body,
        data: metadata,
      },
      channels,
      { ignorePreferences: true },
    )
  }
  catch (error) {
    return dashboardOperationalError(error, 'The notification retry could not be completed.', 'NotificationDeliveryRetryAction.provider', 502)
  }

  const result = results[0]
  if (!result?.success)
    return dashboardOperationalError(result?.error, 'The notification retry failed.', 'NotificationDeliveryRetryAction.result', 502)

  return response.json({ success: true })
}

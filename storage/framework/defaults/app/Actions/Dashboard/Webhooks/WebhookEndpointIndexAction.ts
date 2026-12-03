import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { db, sql } from '@stacksjs/database/runtime'
import { response } from '@stacksjs/router'
import { dashboardRequestValue } from '../dashboard-request'
import { ENDPOINT_LIST_COLUMNS, serializeWebhookEndpointRow, webhookErrorResponse, webhookOwner } from './webhook-records'

export default new Action({
  name: 'Webhook Endpoint Index',
  description: 'Lists webhook endpoints, newest first, optionally for one owner. Never returns secrets.',
  method: 'GET',
  apiResponse: true,
  async handle(request: RequestInstance) {
    const page = Math.min(1_000_000, Math.max(1, Number.parseInt(dashboardRequestValue(request, 'page') || '1', 10) || 1))
    const perPage = Math.min(100, Math.max(1, Number.parseInt(dashboardRequestValue(request, 'per_page') || '25', 10) || 25))
    const owner = webhookOwner(request)
    const status = dashboardRequestValue(request, 'status')
    if (status && status !== 'active' && status !== 'disabled')
      return response.json({ message: 'status is `active` or `disabled`.' }, 422)

    try {
      // Created first, as the store would, so a listing before the first migrate is empty rather than an error.
      const { migrateWebhookTables } = await import('@stacksjs/database/webhook-tables')
      const prepared = await migrateWebhookTables()
      if (!prepared.success)
        throw new Error(prepared.error)

      let query = (db as any).selectFrom('outbound_webhook_endpoints')
      let count = (db as any).selectFrom('outbound_webhook_endpoints')
      if (owner) {
        query = query.where('owner_type', '=', owner.type).where('owner_id', '=', owner.id)
        count = count.where('owner_type', '=', owner.type).where('owner_id', '=', owner.id)
      }
      if (status) {
        query = query.where('status', '=', status)
        count = count.where('status', '=', status)
      }
      const [rows, counted] = await Promise.all([
        query.select([...ENDPOINT_LIST_COLUMNS]).orderBy('created_at', 'desc').limit(perPage).offset((page - 1) * perPage).execute(),
        count.select(sql`count(*) as total`).executeTakeFirst(),
      ])
      const total = Number((counted as { total?: unknown } | undefined)?.total ?? 0)
      return response.json({
        endpoints: (rows as Array<Record<string, any>>).map(serializeWebhookEndpointRow),
        pagination: { page, per_page: perPage, total, total_pages: Math.max(1, Math.ceil(total / perPage)) },
      })
    }
    catch (error) {
      return webhookErrorResponse(error, 'Webhook endpoints could not be read.', 'WebhookEndpointIndexAction')
    }
  },
})

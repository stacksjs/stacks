import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { db } from '@stacksjs/database/runtime'
import { transaction } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { marketingModelError, marketingRecordId } from './marketing-response'

export default new Action({
  name: 'CampaignDestroyAction',
  description: 'Deletes an unused Campaign record from the dashboard.',
  method: 'DELETE',

  async handle(request: RequestInstance) {
    const id = marketingRecordId(request)
    if (!id)
      return response.json({ message: 'A valid campaign id is required.' }, 400)

    try {
      const outcome = await transaction(async (rawTrx) => {
        const trx = rawTrx as unknown as typeof db
        const campaign = await trx
          .selectFrom('campaigns')
          .select(['id', 'status'])
          .where('id', '=', id)
          .executeTakeFirst() as { id: number, status?: string | null } | undefined
        if (!campaign)
          return 'not_found' as const

        const status = String(campaign.status || '')
        const sendRow = await trx
          .selectFrom('campaign_sends')
          .select(trx.fn.count('id').as('count'))
          .where('campaign_id', '=', id)
          .executeTakeFirst()
        if (Number(sendRow?.count || 0) > 0 || ['scheduled', 'sending', 'sent'].includes(status))
          return 'conflict' as const

        await trx.deleteFrom('campaigns').where('id', '=', id).execute()
        return 'deleted' as const
      })

      if (outcome === 'not_found')
        return response.json({ message: 'Campaign not found.' }, 404)
      if (outcome === 'conflict') {
        return response.json({
          message: 'Scheduled campaigns and campaigns with delivery history cannot be deleted.',
        }, 409)
      }

      return response.noContent()
    }
    catch (error) {
      return marketingModelError(error, 'Campaign could not be deleted.', 'CampaignDestroyAction')
    }
  },
})

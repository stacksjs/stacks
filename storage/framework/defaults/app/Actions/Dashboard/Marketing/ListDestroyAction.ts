import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { db } from '@stacksjs/database/runtime'
import { transaction } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { marketingModelError, marketingRecordId } from './marketing-response'

export default new Action({
  name: 'MarketingListDestroyAction',
  description: 'Deletes an unused EmailList record from the dashboard.',
  method: 'DELETE',

  async handle(request: RequestInstance) {
    const id = marketingRecordId(request)
    if (!id)
      return response.json({ message: 'A valid email list id is required.' }, 400)

    try {
      const outcome = await transaction(async (rawTrx) => {
        const trx = rawTrx as unknown as typeof db
        const list = await trx
          .selectFrom('email_lists')
          .select(['id'])
          .where('id', '=', id)
          .executeTakeFirst()
        if (!list)
          return 'not_found' as const

        const [membership, campaign] = await Promise.all([
          trx
            .selectFrom('email_list_subscribers')
            .select(trx.fn.count('id').as('count'))
            .where('email_list_id', '=', id)
            .executeTakeFirst(),
          trx
            .selectFrom('campaigns')
            .select(trx.fn.count('id').as('count'))
            .where('email_list_id', '=', id)
            .executeTakeFirst(),
        ])
        if (Number(membership?.count || 0) > 0 || Number(campaign?.count || 0) > 0)
          return 'conflict' as const

        await trx.deleteFrom('email_lists').where('id', '=', id).execute()
        return 'deleted' as const
      })

      if (outcome === 'not_found')
        return response.json({ message: 'Email list not found.' }, 404)
      if (outcome === 'conflict') {
        return response.json({
          message: 'Archive this list instead. Lists with memberships or campaigns cannot be deleted.',
        }, 409)
      }

      return response.noContent()
    }
    catch (error) {
      return marketingModelError(error, 'Email list could not be deleted.', 'ListDestroyAction')
    }
  },
})

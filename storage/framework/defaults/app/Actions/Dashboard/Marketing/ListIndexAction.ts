import { Action } from '@stacksjs/actions/runtime'
import { db } from '@stacksjs/database/runtime'
import { EmailList } from '@stacksjs/orm'
import { dashboardOperationalError } from '../dashboard-response'
import { normalizeMarketingLists } from './marketing-list-records'

export default new Action({
  name: 'ListIndexAction',
  description: 'Returns persisted email lists with membership and campaign aggregates.',
  method: 'GET',
  apiResponse: true,

  async handle() {
    const weekStart = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 19)
      .replace('T', ' ')

    try {
      const [lists, membershipRows, newMembershipRows, campaignRows] = await Promise.all([
        EmailList.orderBy('name', 'asc').limit(500).get(),
        db
          .selectFrom('email_list_subscribers')
          .select(['email_list_id', 'status', db.fn.count('id').as('count')])
          .groupBy('email_list_id', 'status')
          .execute(),
        db
          .selectFrom('email_list_subscribers')
          .select(['email_list_id', db.fn.count('id').as('count')])
          .where('status', '=', 'subscribed')
          .where('subscribed_at', '>=', weekStart)
          .groupBy('email_list_id')
          .execute(),
        db
          .selectFrom('campaigns')
          .select([
            'email_list_id',
            db.fn.count('id').as('count'),
            db.fn.max('sent_at').as('last_sent_at'),
          ])
          .whereNotNull('email_list_id')
          .groupBy('email_list_id')
          .execute(),
      ])

      return normalizeMarketingLists(lists, membershipRows, newMembershipRows, campaignRows)
    }
    catch (error) {
      return dashboardOperationalError(error, 'Email lists could not be loaded.', 'ListIndexAction')
    }
  },
})

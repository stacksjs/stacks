import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { emailSDK } from '@stacksjs/email'
import { dashboardMailbox, inboxActionError, isUnprovisionedInboxError } from './inbox-request'

export default new Action({
  name: 'InboxStatsAction',
  description: 'Returns aggregate inbox statistics (total/unread/read) for a mailbox.',
  method: 'GET',
  apiResponse: true,

  async handle(request: RequestInstance) {
    let mailbox: string
    try {
      mailbox = dashboardMailbox(request)
    }
    catch (err) {
      return inboxActionError(err, 'Inbox statistics could not be loaded.')
    }

    try {
      const stats = await emailSDK.getInboxStats(mailbox)

      return {
        mailbox,
        ...stats,
      }
    }
    catch (err) {
      if (isUnprovisionedInboxError(err)) {
        return {
          mailbox,
          total: 0,
          unread: 0,
          read: 0,
          unconfigured: true,
        }
      }
      return inboxActionError(err, 'Inbox statistics could not be loaded.')
    }
  },
})

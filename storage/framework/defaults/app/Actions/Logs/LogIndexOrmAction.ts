import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { db } from '@stacksjs/database/runtime'
import { response } from '@stacksjs/router'
import { resolveIndexPagination } from '../Commerce/commerce-action'
import { requireDashboardAdmin } from '../Dashboard/dashboard-response'

export default new Action({
  name: 'Log Index',
  description: 'Log Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    const { perPage, offset } = resolveIndexPagination(request)
    const results = await db
      .selectFrom('logs')
      .selectAll()
      .orderBy('id', 'desc')
      .limit(perPage)
      .offset(offset)
      .execute()

    return response.json(results)
  },
})

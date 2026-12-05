import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { db } from '@stacksjs/database/runtime'
import { response } from '@stacksjs/router'
import { resolveIndexPagination } from '../Commerce/commerce-action'

export default new Action({
  name: 'FetchQueuesAction',
  description: 'Fetch queued jobs with bounded pagination',
  method: 'GET',
  async handle(request: RequestInstance) {
    const { perPage, offset } = resolveIndexPagination(request)
    const queues = await db
      .selectFrom('jobs')
      .selectAll()
      .orderBy('id', 'desc')
      .limit(perPage)
      .offset(offset)
      .execute()

    return response.json(queues)
  },
})

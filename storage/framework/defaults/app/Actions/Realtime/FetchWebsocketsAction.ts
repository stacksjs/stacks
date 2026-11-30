import { Action } from '@stacksjs/actions/runtime'
import { db } from '@stacksjs/database/runtime'
import { response } from '@stacksjs/router'

export default new Action({
  name: 'Websockets Index',
  description: 'Websockets Index ORM Action',
  method: 'GET',
  async handle() {
    const results = await db
      .selectFrom('websockets')
      .selectAll()
      .orderBy('id', 'desc')
      .limit(100)
      .execute()

    return response.json(results)
  },
})

import { Action } from '@stacksjs/actions/runtime'
import { posts } from '@stacksjs/cms'
import { db, sql } from '@stacksjs/database/runtime'
import { response } from '@stacksjs/router'

export default new Action({
  name: 'Post Views Update',
  description: 'Updates the view count for a post',
  method: 'PATCH',
  async handle(request: RequestInstance) {
    const postId = Number(request.getParam('id'))
    if (!Number.isSafeInteger(postId) || postId <= 0)
      return response.json({ error: 'Valid Post ID is required' }, 400)

    await db
      .updateTable('posts')
      .set({ views: sql`COALESCE(views, 0) + 1` } as never)
      .where('id', '=', postId)
      .execute()

    const updatedPost = await posts.fetchById(postId)
    if (!updatedPost)
      return response.json({ error: `Post with ID ${postId} not found` }, 404)

    return response.json(updatedPost)
  },
})

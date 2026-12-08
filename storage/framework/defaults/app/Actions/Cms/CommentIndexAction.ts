import { Action } from '@stacksjs/actions/runtime'
import { comments } from '@stacksjs/cms'
import { response } from '@stacksjs/router'

export default new Action({
  name: 'Comment Index',
  description: 'Comment Index ORM Action',
  method: 'GET',
  async handle(request: RequestInstance) {
    const rawId = request.get('commentables_id') ?? request.getParam('commentables_id')
    const rawType = request.get('commentables_type') ?? request.getParam('commentables_type')
    const commentablesId = Number(rawId)
    const commentablesType = typeof rawType === 'string' ? rawType.trim() : ''

    if (!Number.isSafeInteger(commentablesId) || commentablesId <= 0 || !commentablesType) {
      return response.json(
        { message: 'Valid positive integer commentables_id and non-empty commentables_type are required.' },
        422,
      )
    }

    const rawPage = Number(request.get('page') ?? 1)
    const rawPerPage = Number(request.get('per_page') ?? request.get('perPage') ?? 50)
    const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1
    const perPage = Number.isFinite(rawPerPage) && rawPerPage >= 1 ? Math.min(100, Math.floor(rawPerPage)) : 50

    const results = await comments.fetchCommentsByCommentables(commentablesId, commentablesType)
    const list = Array.isArray(results) ? results : []
    const offset = (page - 1) * perPage
    return response.json({
      data: list.slice(offset, offset + perPage),
      meta: {
        page,
        perPage,
        total: list.length,
      },
    })
  },
})

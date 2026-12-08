import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { db, getDatabaseDialect, sqlHelpers } from '@stacksjs/database/runtime'
import { kanbanActionError, kanbanError } from './kanban-response'

interface ReorderInput {
  boardId?: unknown
  order?: unknown
}

/**
 * `POST /api/dashboard/kanban/columns/reorder`.
 *
 * Bulk rewrite column positions for a board. The submitted `order`
 * is an array of column ids in their new display order; index becomes
 * the row's new `position`. Wrapped in a transaction so a partial
 * failure doesn't leave the board with a half-renumbered column row.
 *
 * Why scoped to a board? Two reasons:
 *   1. Validation: every id in `order` must belong to the same
 *      board — otherwise a drag in one board could accidentally
 *      renumber columns in another board sharing the same row order.
 *   2. Index hit: the `(board_id, position)` index gives a tight
 *      lookup for the post-reorder card query.
 */
export default new Action({
  name: 'Kanban Columns Reorder',
  description: 'Bulk-rewrite `position` on a board\'s columns.',
  method: 'POST',
  apiResponse: true,
  async handle(request: RequestInstance<ReorderInput>) {
    const body = request.all()

    const boardId = Number(body.boardId)
    if (!Number.isSafeInteger(boardId) || boardId <= 0) {
      return kanbanError('`boardId` is required.', 400)
    }
    if (!Array.isArray(body.order) || body.order.length === 0) {
      return kanbanError('`order` must be a non-empty array of column ids.', 400)
    }
    if (body.order.length > 200) {
      return kanbanError('`order` cannot exceed 200 column ids.', 422)
    }
    const ids: number[] = []
    for (const v of body.order) {
      const n = Number(v)
      if (!Number.isSafeInteger(n) || n <= 0) {
        return kanbanError('`order` contains an invalid id.', 400)
      }
      ids.push(n)
    }
    if (new Set(ids).size !== ids.length) {
      return kanbanError('`order` contains duplicate ids.', 400)
    }

    try {
      // Verify every column belongs to the named board AND update positions
      // atomically inside a single transaction (eliminating TOCTOU and N+1).
      const { param } = sqlHelpers(getDatabaseDialect())
      const placeholders = ids.map((_, index) => param(index + 1)).join(',')
      const result = await db.transaction(async (rawTrx) => {
        const qb = rawTrx as unknown as typeof db
        const matchRows = await qb.unsafe(
          `SELECT COUNT(*) AS c FROM board_columns WHERE id IN (${placeholders}) AND board_id = ${param(ids.length + 1)}`,
          [...ids, boardId],
        ).execute() as Array<{ c: number }>
        const matched = Number(matchRows?.[0]?.c ?? 0)
        if (matched !== ids.length)
          return { error: 'One or more column ids do not belong to the named board.' }

        const params: number[] = []
        const cases: string[] = []
        for (let i = 0; i < ids.length; i++) {
          const idParam = param(params.length + 1)
          params.push(ids[i]!)
          const posParam = param(params.length + 1)
          params.push(i)
          cases.push(`WHEN ${idParam} THEN ${posParam}`)
        }
        const inPlaceholders = ids.map((id) => {
          const p = param(params.length + 1)
          params.push(id)
          return p
        }).join(',')
        const boardParam = param(params.length + 1)
        params.push(boardId)

        await qb.unsafe(
          `UPDATE board_columns SET position = CASE id ${cases.join(' ')} END WHERE id IN (${inPlaceholders}) AND board_id = ${boardParam}`,
          params,
        ).execute()
        return { reordered: ids.length }
      })
      if ('error' in result && result.error)
        return kanbanError(result.error, 400)
      return { reordered: ids.length }
    }
    catch (err) {
      return kanbanActionError(err, 'ColumnsReorderAction')
    }
  },
})

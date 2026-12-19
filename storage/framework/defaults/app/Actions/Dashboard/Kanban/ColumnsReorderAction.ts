import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { db, getDatabaseDialect, sqlHelpers } from '@stacksjs/database/runtime'
import { decimalInput } from './kanban-input'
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

    const boardId = decimalInput(body.boardId)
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
      const n = decimalInput(v)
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
      const lock = getDatabaseDialect() === 'sqlite' ? '' : ' FOR UPDATE'
      const result = await db.transaction(async (rawTrx) => {
        const qb = rawTrx as unknown as typeof db
        const rows = await qb.unsafe(
          `SELECT id FROM board_columns WHERE board_id = ${param(1)} ORDER BY id LIMIT 201${lock}`,
          [boardId],
        ).execute() as Array<{ id: number }>
        if (rows.length > ids.length)
          return { conflict: 'The columns have changed. Reload the board and try again.' }
        const existing = new Set(rows.map(row => Number(row.id)))
        if (ids.some(id => !existing.has(id)))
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
      if ('conflict' in result && result.conflict)
        return kanbanError(result.conflict, 409)
      if ('error' in result && result.error)
        return kanbanError(result.error, 400)
      return { reordered: ids.length }
    }
    catch (err) {
      return kanbanActionError(err, 'ColumnsReorderAction')
    }
  },
})

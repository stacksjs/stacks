import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { db, getDatabaseDialect, sqlHelpers } from '@stacksjs/database/runtime'
import { decimalInput } from './kanban-input'
import { kanbanActionError, kanbanError } from './kanban-response'

interface ReorderInput {
  /**
   * Ordered list of board ids in their new display order. Array index
   * becomes the row's new `position`. Clients sending a partial list
   * (e.g. only the moved id) will leave other boards' positions
   * untouched — the canonical "after a drag, send the full visible
   * list" semantics avoids drift.
   */
  order?: unknown
}

/**
 * `POST /api/dashboard/kanban/boards/reorder`.
 *
 * Rewrites the `position` column on every board in the submitted list
 * to match its index. Wrapped in a transaction so a partial failure
 * doesn't leave the boards index half-renumbered.
 *
 * Why not PATCH each board's position one-at-a-time? Two reasons:
 *   1. N round-trips become 1 — the page already knows the new order
 *      when the drag ends, so we shouldn't pretend it's N independent
 *      operations.
 *   2. Atomicity. Mid-flight UI state where some boards have the new
 *      position and some don't shows up as out-of-order rendering on
 *      the next paint.
 */
export default new Action({
  name: 'Kanban Boards Reorder',
  description: 'Bulk-rewrite `position` on a list of boards to match the submitted order.',
  method: 'POST',
  apiResponse: true,
  async handle(request: RequestInstance<ReorderInput>) {
    const body = request.all()
    if (!Array.isArray(body.order) || body.order.length === 0) {
      return kanbanError('`order` must be a non-empty array of board ids.', 400)
    }
    if (body.order.length > 200) {
      return kanbanError('`order` cannot exceed 200 board ids.', 422)
    }
    const ids: number[] = []
    for (const v of body.order) {
      const n = decimalInput(v)
      if (!Number.isSafeInteger(n) || n <= 0) {
        return kanbanError('`order` contains an invalid id.', 400)
      }
      ids.push(n)
    }
    // Reject duplicates — they'd cause the same row to be written
    // multiple times with the LAST index winning, which silently
    // contradicts the visible order.
    if (new Set(ids).size !== ids.length) {
      return kanbanError('`order` contains duplicate ids.', 400)
    }

    try {
      const { param } = sqlHelpers(getDatabaseDialect())
      const lock = getDatabaseDialect() === 'sqlite' ? '' : ' FOR UPDATE'
      const reordered = await db.transaction(async (rawTrx) => {
        const qb = rawTrx as unknown as typeof db
        const placeholders = ids.map((_, index) => param(index + 1)).join(',')
        const rows = await qb.unsafe(
          `SELECT id FROM boards WHERE id IN (${placeholders}) AND archived = false ORDER BY id${lock}`,
          ids,
        ).execute() as Array<{ id: number }>
        if (rows.length !== ids.length)
          return false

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
        await qb.unsafe(
          `UPDATE boards SET position = CASE id ${cases.join(' ')} END WHERE id IN (${inPlaceholders})`,
          params,
        ).execute()
        return true
      })
      if (!reordered)
        return kanbanError('A board was archived or deleted. Reload the board list and try again.', 409)
      return { reordered: ids.length }
    }
    catch (err) {
      return kanbanActionError(err, 'BoardsReorderAction')
    }
  },
})

import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { db, getDatabaseDialect, sqlHelpers } from '@stacksjs/database/runtime'
import { decimalInput } from './kanban-input'
import { kanbanActionError, kanbanError } from './kanban-response'

interface ColumnReorder {
  columnId: number
  order: number[]
}

interface ReorderInput {
  /**
   * Per-column ordered lists. Each entry rewrites every card in that
   * column to match the supplied order, AND sets `column_id` for any
   * card that moved in from a different column (cross-column drag).
   *
   * Example shape:
   *
   *   {
   *     columns: [
   *       { columnId: 1, order: [5, 3, 7] },   // Todo
   *       { columnId: 2, order: [4, 8] },       // In Progress
   *       { columnId: 3, order: [] },           // Done — emptied
   *     ]
   *   }
   *
   * Sending the full per-column state (not just the moved card)
   * avoids the "neighbour position drift" footgun where a card-move
   * leaves siblings with stale positions.
   */
  columns?: unknown
}

/**
 * `POST /api/dashboard/kanban/cards/reorder`.
 *
 * The drag-and-drop hot path. Rewrites card positions and column
 * assignments across one or more columns of a single board in a single
 * transaction. Validates that every card and every column belongs to
 * the same board so a malformed payload can't reassign cards across
 * boards (would break `cards.board_id` denormalisation).
 *
 * Returns `{ moved: <count> }` — the count is informational for
 * client-side toast messages, not load-bearing.
 */
export default new Action({
  name: 'Kanban Cards Reorder',
  description: 'Bulk-rewrite cards.{column_id, position} across one or more columns of the same board.',
  method: 'POST',
  apiResponse: true,
  async handle(request: RequestInstance<ReorderInput>) {
    const body = request.all()

    if (!Array.isArray(body.columns) || body.columns.length === 0) {
      return kanbanError('`columns` must be a non-empty array.', 400)
    }
    if (body.columns.length > 100) {
      return kanbanError('At most 100 columns can be reordered in one request.', 422)
    }

    // Parse + validate. Each entry needs a positive integer columnId
    // and a (possibly empty) array of positive integer card ids.
    const reorders: ColumnReorder[] = []
    const seenColumns = new Set<number>()
    const allCardIds = new Set<number>()
    for (const raw of body.columns) {
      if (!raw || typeof raw !== 'object')
        return kanbanError('`columns[]` entry must be an object.', 400)
      const columnId = decimalInput(raw.columnId)
      if (!Number.isSafeInteger(columnId) || columnId <= 0)
        return kanbanError('`columns[].columnId` must be a positive integer.', 400)
      if (seenColumns.has(columnId))
        return kanbanError('Duplicate columnId in reorder request.', 400)
      seenColumns.add(columnId)
      if (!Array.isArray(raw.order))
        return kanbanError('`columns[].order` must be an array.', 400)
      const order: number[] = []
      for (const v of raw.order) {
        const n = decimalInput(v)
        if (!Number.isSafeInteger(n) || n <= 0)
          return kanbanError('`columns[].order` contains an invalid card id.', 400)
        if (allCardIds.has(n))
          return kanbanError('A card id appears in more than one column.', 400)
        allCardIds.add(n)
        if (allCardIds.size > 500)
          return kanbanError('At most 500 cards can be reordered in one request.', 422)
        order.push(n)
      }
      reorders.push({ columnId, order })
    }

    if (reorders.length === 0) {
      return { moved: 0 }
    }

    try {
      // Verify column & card ownership AND batch-update positions inside a
      // single transaction so concurrent board moves cannot slip between
      // check and write (TOCTOU), and up to 500 card moves execute in 1 UPDATE.
      const dialect = getDatabaseDialect()
      const { param } = sqlHelpers(dialect)
      const lock = dialect === 'sqlite' ? '' : ' FOR UPDATE'
      const columnIds = reorders.map(r => r.columnId)
      const colPlaceholders = columnIds.map((_, index) => param(index + 1)).join(',')

      const txResult = await db.transaction(async (rawTrx) => {
        const qb = rawTrx as unknown as typeof db
        const colRows = await qb.unsafe(
          `SELECT id, board_id FROM board_columns WHERE id IN (${colPlaceholders}) ORDER BY id${lock}`,
          columnIds,
        ).execute() as Array<{ id: number, board_id: number }>
        if (colRows.length !== columnIds.length)
          return { error: 'One or more column ids do not exist.' }
        const boardIds = new Set(colRows.map(r => r.board_id))
        if (boardIds.size > 1)
          return { error: 'All columns in a reorder request must belong to the same board.' }
        const boardId = colRows[0]?.board_id

        // The dashboard sends every active card in each affected column,
        // including the source. Check that snapshot even for an empty order.
        const active = await qb.unsafe(
          `SELECT id FROM cards WHERE column_id IN (${colPlaceholders}) AND board_id = ${param(columnIds.length + 1)} AND archived = false LIMIT 501${lock}`,
          [...columnIds, boardId],
        ).execute() as Array<{ id: number }>
        if (active.length !== allCardIds.size || active.some(row => !allCardIds.has(Number(row.id))))
          return { conflict: 'The cards have changed. Reload the board and try again.' }

        if (allCardIds.size > 0) {
          const params: number[] = []
          const colCases: string[] = []
          const posCases: string[] = []
          const updateIds: number[] = []

          for (const { columnId, order } of reorders) {
            for (let i = 0; i < order.length; i++) {
              const cardId = order[i]!
              updateIds.push(cardId)
              const idP1 = param(params.length + 1)
              params.push(cardId)
              const colP = param(params.length + 1)
              params.push(columnId)
              colCases.push(`WHEN ${idP1} THEN ${colP}`)
            }
          }
          for (const { order } of reorders) {
            for (let i = 0; i < order.length; i++) {
              const cardId = order[i]!
              const idP2 = param(params.length + 1)
              params.push(cardId)
              const posP = param(params.length + 1)
              params.push(i)
              posCases.push(`WHEN ${idP2} THEN ${posP}`)
            }
          }
          const inPlaceholders = updateIds.map((cardId) => {
            const p = param(params.length + 1)
            params.push(cardId)
            return p
          }).join(',')
          const boardParam = param(params.length + 1)
          params.push(boardId!)

          await qb.unsafe(
            `UPDATE cards SET column_id = CASE id ${colCases.join(' ')} END, position = CASE id ${posCases.join(' ')} END WHERE id IN (${inPlaceholders}) AND board_id = ${boardParam}`,
            params,
          ).execute()
        }

        return { moved: allCardIds.size, boardId }
      })

      if ('conflict' in txResult && txResult.conflict)
        return kanbanError(txResult.conflict, 409)
      if ('error' in txResult && txResult.error)
        return kanbanError(txResult.error, 400)

      return txResult
    }
    catch (err) {
      return kanbanActionError(err, 'CardsReorderAction')
    }
  },
})

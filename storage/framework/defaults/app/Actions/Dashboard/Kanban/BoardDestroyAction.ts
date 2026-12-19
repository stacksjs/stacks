import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { db, getDatabaseDialect, sqlHelpers } from '@stacksjs/database/runtime'
import { removeCardAttachments, storageDisks } from './card-attachments'
import { kanbanId } from './kanban-input'
import { kanbanActionError, kanbanError } from './kanban-response'

/**
 * `DELETE /api/dashboard/kanban/boards/:id`.
 *
 * Hard delete with cascade: removes the board, its columns, its cards,
 * its labels, the relevant pivot rows in `card_labels` and
 * `card_assignees`, the cards' attachments (files and rows), and the
 * feedback links issued for the board. No DB-level FK cascade to lean on — the existing
 * Stacks migration convention is app-layer integrity, so the cascade
 * lives in this action.
 *
 * Order matters: pivots first (they reference card_id), then cards,
 * then columns, then labels, then the board itself. Reverse-of-FK
 * order so no statement runs against rows that still have referents.
 *
 * Soft-archive is a different operation — call PATCH with
 * `{ archived: true }`. This action is the hard delete; data is gone.
 */
export default new Action({
  name: 'Kanban Board Destroy',
  description: 'Hard-deletes a board and all of its columns, cards, labels, and pivot rows.',
  method: 'DELETE',
  apiResponse: true,
  async handle(request: RequestInstance) {
    const id = kanbanId(request.getParam('id'))
    if (!id) {
      return kanbanError('Invalid board id', 400)
    }

    try {
      const openDisk = await storageDisks()
      await db.transaction(async (rawTrx) => {
        const qb = rawTrx as unknown as typeof db
        // Postgres numbers its parameters, so the `?` these carried bound
        // nothing there (stacksjs/stacks#2846).
        const { param } = sqlHelpers(getDatabaseDialect())
        // Attachments first, files and rows (stacksjs/stacks#2881), so a disk
        // that refuses leaves every card here whole.
        await removeCardAttachments(qb, {
          sql: `card_id IN (SELECT id FROM cards WHERE board_id = ${param(1)})`,
          params: [id],
        }, openDisk)
        // Pivots + card-scoped children first — they reference cards.
        await qb.unsafe(
          `DELETE FROM card_labels WHERE card_id IN (SELECT id FROM cards WHERE board_id = ${param(1)})`,
          [id],
        ).execute()
        await qb.unsafe(
          `DELETE FROM card_assignees WHERE card_id IN (SELECT id FROM cards WHERE board_id = ${param(1)})`,
          [id],
        ).execute()
        // Card comments use the same
        // card-scoped pattern as the pivots.
        await qb.unsafe(
          `DELETE FROM card_comments WHERE card_id IN (SELECT id FROM cards WHERE board_id = ${param(1)})`,
          [id],
        ).execute()
        // Cards (denormalised board_id avoids the column join).
        await qb.deleteFrom('cards').where('board_id', '=', id).execute()
        // Feedback links name this board. Left behind they are tokens for a
        // board that no longer exists, each carrying who it was issued to.
        await qb.deleteFrom('feedback_tokens').where('board_id', '=', id).execute()
        // Columns + labels — both directly reference board_id.
        await qb.deleteFrom('board_columns').where('board_id', '=', id).execute()
        await qb.deleteFrom('labels').where('board_id', '=', id).execute()
        // Finally the board itself.
        await qb.deleteFrom('boards').where('id', '=', id).execute()
      })

      return { deleted: true, id }
    }
    catch (err) {
      return kanbanActionError(err, 'BoardDestroyAction')
    }
  },
})

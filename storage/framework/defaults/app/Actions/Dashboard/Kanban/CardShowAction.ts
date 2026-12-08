import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { db, getDatabaseDialect, sqlHelpers } from '@stacksjs/database/runtime'
import { cardAttachments } from './card-attachments'
import { modelBoolean } from './kanban-model'
import { kanbanActionError, kanbanError } from './kanban-response'

interface CardRow {
  id: number
  uuid: string | null
  column_id: number
  board_id: number
  title: string
  description: string | null
  position: number
  created_by_user_id: number | null
  due_date: string | null
  // SQLite stores booleans as 0/1 INTEGER columns; Postgres returns real booleans.
  archived: number | boolean
  created_at: string | null
  updated_at: string | null
}

/**
 * `GET /api/dashboard/kanban/cards/:id`.
 *
 * Fetches a single card with everything the detail modal needs in one
 * round-trip: labels, assignees, comments. The board view's cards
 * already carry labels + assignees (BoardShowAction batches the
 * pivots) — this endpoint is for the case where the user lands
 * directly on a card URL or refreshes mid-modal.
 *
 * The card itself, then four in parallel via `Promise.all`:
 *   1. Labels via the card_labels pivot (with the label row).
 *   2. Assignees via the card_assignees pivot (with user.name/email).
 *   3. Comments (denormalised user name/email for display).
 *   4. Attachments, each with a freshly signed, expiring URL. They live on a
 *      private disk, so there is no path a browser could fetch.
 */
export default new Action({
  name: 'Kanban Card Show',
  description: 'Returns a single card with its labels, assignees, and comments thread.',
  method: 'GET',
  apiResponse: true,
  async handle(request: RequestInstance) {
    const id = Number(request.getParam('id'))
    if (!Number.isSafeInteger(id) || id <= 0) {
      return kanbanError('Invalid card id', 400)
    }

    try {
      // Postgres numbers its parameters, so the `?` these carried bound
      // nothing there (stacksjs/stacks#2846).
      const { param } = sqlHelpers(getDatabaseDialect())
      const cardRows = await db.unsafe(
        `SELECT * FROM cards WHERE id = ${param(1)} LIMIT 1`,
        [id],
      ).execute() as unknown as CardRow[]
      const card = cardRows?.[0]
      if (!card) {
        return kanbanError('Card not found', 404)
      }

      const [labels, assignees, comments, attachments] = await Promise.all([
        db.unsafe(
          `SELECT l.id, l.name, l.color
          FROM card_labels cl
          JOIN labels l ON l.id = cl.label_id
          WHERE cl.card_id = ${param(1)}
          ORDER BY l.name ASC`,
          [id],
        ).execute() as unknown as Array<{ id: number, name: string, color: string }>,
        db.unsafe(
          `SELECT ca.user_id, ca.assigned_by_user_id, ca.created_at, u.name, u.email
          FROM card_assignees ca
          LEFT JOIN users u ON u.id = ca.user_id
          WHERE ca.card_id = ${param(1)}`,
          [id],
        ).execute() as unknown as Array<{ user_id: number, assigned_by_user_id: number | null, created_at: string | null, name: string | null, email: string | null }>,
        db.unsafe(
          `SELECT cc.id, cc.uuid, cc.user_id, cc.body, cc.created_at, cc.updated_at, u.name, u.email
          FROM card_comments cc
          LEFT JOIN users u ON u.id = cc.user_id
          WHERE cc.card_id = ${param(1)}
          ORDER BY cc.created_at ASC, cc.id ASC`,
          [id],
        ).execute() as unknown as Array<{ id: number, uuid: string | null, user_id: number | null, body: string, created_at: string | null, updated_at: string | null, name: string | null, email: string | null }>,
        // Each one carries a freshly signed, expiring URL: the bytes are on a
        // private disk, so there is no path the browser could fetch.
        cardAttachments(id),
      ])

      return {
        card: {
          id: card.id,
          uuid: card.uuid,
          columnId: card.column_id,
          boardId: card.board_id,
          title: card.title,
          description: card.description,
          position: card.position,
          createdByUserId: card.created_by_user_id,
          dueDate: card.due_date,
          archived: modelBoolean(card, 'archived'),
          createdAt: card.created_at,
          updatedAt: card.updated_at,
        },
        labels: (labels ?? []).map(l => ({ id: l.id, name: l.name, color: l.color })),
        assignees: (assignees ?? []).map(a => ({
          userId: a.user_id,
          name: a.name,
          email: a.email,
          assignedByUserId: a.assigned_by_user_id,
          assignedAt: a.created_at,
        })),
        attachments,
        comments: (comments ?? []).map(c => ({
          id: c.id,
          uuid: c.uuid,
          userId: c.user_id,
          body: c.body,
          authorName: c.name,
          authorEmail: c.email,
          createdAt: c.created_at,
          updatedAt: c.updated_at,
        })),
      }
    }
    catch (err) {
      return kanbanActionError(err, 'CardShowAction')
    }
  },
})

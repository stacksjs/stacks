import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { db, getDatabaseDialect, sqlHelpers } from '@stacksjs/database/runtime'
import { decimalInput } from './kanban-input'
import { kanbanActionError, kanbanError } from './kanban-response'

interface SyncInput {
  userIds?: unknown
}

/**
 * `POST /api/dashboard/kanban/cards/:id/assignees`.
 *
 * Replaces the set of users assigned to a card. Sync semantics —
 * pass the new full list of user ids, the action diffs against
 * what's currently attached.
 *
 * Stamps `assigned_by_user_id` on each new pivot row from the
 * request's authenticated user (when available) so the card detail
 * modal can surface "assigned by X" attribution. Unauthenticated
 * dev-dashboard calls leave it null.
 *
 * Cross-validation: each user id must exist. Doesn't validate
 * board-scoped membership — kanban users aren't (currently) team-
 * scoped; any platform user can be assigned to any card. A future
 * board-membership feature can tighten this contract.
 */
export default new Action({
  name: 'Kanban Card Assignees Sync',
  description: 'Replaces the set of users assigned to a card.',
  method: 'POST',
  apiResponse: true,
  async handle(request: RequestInstance<SyncInput>) {
    const cardId = decimalInput(request.getParam('id'))
    if (!Number.isSafeInteger(cardId) || cardId <= 0)
      return kanbanError('Invalid card id', 400)

    const body = request.all()
    if (!Array.isArray(body.userIds))
      return kanbanError('`userIds` must be an array of user ids (possibly empty).', 400)
    if (body.userIds.length > 200)
      return kanbanError('`userIds` cannot exceed 200 entries.', 422)

    const userIds: number[] = []
    for (const v of body.userIds) {
      const n = decimalInput(v)
      if (!Number.isSafeInteger(n) || n <= 0)
        return kanbanError('`userIds` contains an invalid id.', 400)
      userIds.push(n)
    }
    const uniqueUserIds = Array.from(new Set(userIds))

    try {
      const requester = await request.user()
      const assignedByUserId = requester && Number.isInteger(Number(requester.id))
        ? Number(requester.id)
        : null
      const dialect = getDatabaseDialect()
      const { param } = sqlHelpers(dialect)
      const lock = dialect === 'sqlite' ? '' : ' FOR UPDATE'
      return await db.transaction(async (rawTrx) => {
        const qb = rawTrx as unknown as typeof db
        const cards = await qb.unsafe(`SELECT id FROM cards WHERE id = ${param(1)}${lock}`, [cardId]).execute() as Array<{ id: number }>
        if (!cards.length)
          return kanbanError('Card not found.', 404)

        const placeholders = uniqueUserIds.map((_, index) => param(index + 1)).join(',')
        const users = uniqueUserIds.length === 0 ? [] : await qb.unsafe(
          `SELECT id, name, email FROM users WHERE id IN (${placeholders}) ORDER BY name, id${lock}`,
          uniqueUserIds,
        ).execute() as Array<{ id: number, name: string | null, email: string | null }>
        if (users.length !== uniqueUserIds.length)
          return kanbanError('One or more user ids do not exist.', 400)

        // Unchanged assignments retain their original author and timestamp.
        const current = await qb.unsafe(
          `SELECT user_id FROM card_assignees WHERE card_id = ${param(1)}`,
          [cardId],
        ).execute() as Array<{ user_id: number }>
        const existing = new Set(current.map(row => Number(row.user_id)))
        const removed = [...existing].filter(id => !uniqueUserIds.includes(id))
        if (removed.length) {
          const ids = removed.map((_, index) => param(index + 2)).join(',')
          await qb.unsafe(`DELETE FROM card_assignees WHERE card_id = ${param(1)} AND user_id IN (${ids})`, [cardId, ...removed]).execute()
        }
        const added = uniqueUserIds.filter(id => !existing.has(id))
        if (added.length) {
          await qb.insertInto('card_assignees').values(added.map(userId => ({
            card_id: cardId,
            user_id: userId,
            assigned_by_user_id: assignedByUserId,
          }))).execute()
        }

        return { cardId, assignees: users.map(r => ({ userId: r.id, name: r.name, email: r.email })) }
      })
    }
    catch (err) {
      return kanbanActionError(err, 'CardAssigneesSyncAction')
    }
  },
})

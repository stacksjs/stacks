import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { db } from '@stacksjs/database/runtime'
import { isUniqueViolation, transaction } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { dashboardOperationalError } from '../dashboard-response'
import { findRow, slugify, str, timestamp } from './content-input'

/**
 * `PATCH /api/dashboard/tags/{id}` — updates a CMS tag from the dashboard.
 */
export default new Action({
  name: 'TagUpdateAction',
  description: 'Updates a CMS tag from the dashboard.',
  method: 'PATCH',
  async handle(request: RequestInstance) {
    const rawId = str(request.getParam('id')).trim()
    if (!/^\d+$/.test(rawId))
      return response.json({ message: 'Invalid tag id.' }, 400)
    const id = Number(rawId)

    const name = str(request.get('name')).trim()
    const description = str(request.get('description'))
    const slug = slugify(str(request.get('slug')) || name)

    if (!name)
      return response.json({ message: 'Name is required.' }, 422)

    if (!slug)
      return response.json({ message: 'Slug could not be derived from the name; enter one.' }, 422)

    try {
      const outcome = await transaction(async (rawTrx) => {
        const trx = rawTrx as unknown as typeof db
        const existing = await trx
          .selectFrom('tags')
          .select(['id'])
          .where('id', '=', id)
          .executeTakeFirst()

        if (!existing)
          return { status: 'not_found' as const }

        const duplicateSlug = await trx
          .selectFrom('tags')
          .select(['id'])
          .where('slug', '=', slug)
          .where('id', '!=', id)
          .executeTakeFirst()

        const duplicateName = duplicateSlug || await trx
          .selectFrom('tags')
          .select(['id'])
          .where('name', '=', name)
          .where('id', '!=', id)
          .executeTakeFirst()

        if (duplicateName)
          return { status: 'duplicate' as const }

        await trx
          .updateTable('tags')
          .set({
            name,
            slug,
            description,
            updated_at: timestamp(),
          } as any)
          .where('id', '=', id)
          .execute()

        const updated = await findRow('tags', id, trx)
        return { status: 'ok' as const, row: updated }
      })

      if (outcome.status === 'not_found')
        return response.json({ message: 'Tag not found.' }, 404)
      if (outcome.status === 'duplicate')
        return response.json({ message: 'A tag with that name or slug already exists.' }, 422)

      return response.json(outcome.row)
    }
    catch (error) {
      if (isUniqueViolation(error))
        return response.json({ message: 'A tag with that name or slug already exists.' }, 422)
      return dashboardOperationalError(error, 'Tag could not be updated.', 'TagUpdateAction', 500)
    }
  },
})

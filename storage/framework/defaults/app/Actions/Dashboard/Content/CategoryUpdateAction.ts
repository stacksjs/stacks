import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { db } from '@stacksjs/database/runtime'
import { transaction } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { dashboardOperationalError } from '../dashboard-response'
import { findRow, slugify, str, timestamp } from './content-input'

/**
 * `PATCH /api/dashboard/categories/{id}` — updates a CMS category from the dashboard.
 */
export default new Action({
  name: 'CategoryUpdateAction',
  description: 'Updates a CMS category from the dashboard.',
  method: 'PATCH',
  async handle(request: RequestInstance) {
    const rawId = str(request.getParam('id')).trim()
    if (!/^\d+$/.test(rawId))
      return response.json({ message: 'Invalid category id.' }, 400)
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
          .selectFrom('categorizables')
          .select(['id'])
          .where('id', '=', id)
          .where('categorizable_type', '=', 'posts')
          .executeTakeFirst()

        if (!existing)
          return { status: 'not_found' as const }

        const duplicate = await trx
          .selectFrom('categorizables')
          .select(['id'])
          .where('categorizable_type', '=', 'posts')
          .where('slug', '=', slug)
          .where('id', '!=', id)
          .executeTakeFirst()

        if (duplicate)
          return { status: 'duplicate' as const }

        await trx
          .updateTable('categorizables')
          .set({
            name,
            slug,
            description,
            updated_at: timestamp(),
          } as any)
          .where('id', '=', id)
          .execute()

        const updated = await findRow('categorizables', id, trx)
        return { status: 'ok' as const, row: updated }
      })

      if (outcome.status === 'not_found')
        return response.json({ message: 'Category not found.' }, 404)
      if (outcome.status === 'duplicate')
        return response.json({ message: 'A category with that slug already exists.' }, 422)

      return response.json(outcome.row)
    }
    catch (error) {
      return dashboardOperationalError(error, 'Category could not be updated.', 'CategoryUpdateAction', 500)
    }
  },
})

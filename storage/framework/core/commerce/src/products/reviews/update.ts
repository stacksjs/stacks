import type { ModelRow, Review, UpdateModelData } from '@stacksjs/orm'
import { db, sqlHelpers } from '@stacksjs/database/runtime'
import { env } from '@stacksjs/env'
import { asModelRow } from '../../utils/model-row'
import { formatDate } from '@stacksjs/orm'

type ReviewJsonResponse = ModelRow<typeof Review>
type ReviewUpdate = UpdateModelData<typeof Review>

/**
 * Update a review
 *
 * @param id The id of the review to update
 * @param data The review data to update
 * @returns The updated review record
 */
export async function update(id: number, data: ReviewUpdate): Promise<ReviewJsonResponse | undefined> {
  try {
    if (!id)
      throw new Error('Review ID is required for update')

    const result = await db
      .updateTable('reviews')
      .set({
        ...data,
        updated_at: formatDate(new Date()),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirst()

    if (!result)
      return undefined

    return asModelRow<ReviewJsonResponse>(result)
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to update review: ${error.message}`)
    }

    throw error
  }
}

/**
 * Update a review's vote counts
 *
 * @param id The ID of the review
 * @param voteType The type of vote ('helpful' or 'unhelpful')
 * @param increment Whether to increment (true) or decrement (false) the vote count
 * @returns The updated review with new vote counts
 */
export async function updateVotes(
  id: number,
  voteType: 'helpful' | 'unhelpful',
  increment: boolean = true,
): Promise<ReviewJsonResponse> {
  try {
    const column = voteType === 'helpful' ? 'helpful_votes' : 'unhelpful_votes'
    const expr = increment
      ? `COALESCE("${column}", 0) + 1`
      : `MAX(COALESCE("${column}", 0) - 1, 0)`

    // Postgres numbers its parameters, so a `?` here reached the server as an
    // operator and the bindings never bound (stacksjs/stacks#2846). Resolved
    // from the connection the way this package's other raw statements do, which
    // `src/tests/sql-dialect-portability.test.ts` holds every commerce caller to.
    const { param } = sqlHelpers(env.DB_CONNECTION || 'sqlite')
    const result = await db
      .unsafe(
        `UPDATE "reviews" SET "${column}" = ${expr}, "updated_at" = ${param(1)} WHERE "id" = ${param(2)} RETURNING *`,
        [formatDate(new Date()), id],
      )
      .execute()

    const row = Array.isArray(result) ? result[0] : result

    if (!row)
      throw new Error('Failed to update review votes')

    /*
     * A `RETURNING *` through raw SQL, so the row's shape is the statement's
     * rather than the schema's, and has to be stated once - here.
     *
     * `asModelRow` rather than `asRow`: both state the type, but the row is
     * still whatever the database returned, which is column names only.
     * `ReviewJsonResponse` promises the declared spellings too, so a plain cast
     * would assert half a shape that is not there (stacksjs/stacks#2417).
     */
    return asModelRow<ReviewJsonResponse>(row)
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to update review votes: ${error.message}`)
    }

    throw error
  }
}

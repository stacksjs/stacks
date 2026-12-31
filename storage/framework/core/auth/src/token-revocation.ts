import { db, getDatabaseDialect, markContextWrote, sqlDateTimeLiteral, sqlHelpers } from '@stacksjs/database/runtime'
import { HttpError } from '@stacksjs/error-handling'
import { recordModelAudit } from '@stacksjs/orm/traits/audit'
import { identityAuditEnabled } from './identity-audit'

interface TokenIdRow { id: number | string | bigint }
interface RevokingToken extends TokenIdRow { revoked: boolean | number | string | null }

async function auditRevokedToken(token: RevokingToken): Promise<void> {
  if (token.revoked === true || Number(token.revoked) === 1) return

  await recordModelAudit('PersonalAccessToken', token.id, { revoked: token.revoked }, { revoked: true })
}

/** Revoke one access/refresh pair without partially applying a failed logout. */
export async function revokeTokenPair(selector: { id: number } | { hash: string }): Promise<void> {
  const audit = identityAuditEnabled()
  await db.transaction(async (trx) => {
    const sql = sqlHelpers(getDatabaseDialect())
    const byId = 'id' in selector
    // Match refresh and bulk revocation's access-row lock. A failed cascade
    // rolls back as one unit, and no unrelated session is selected (#2610).
    const rows = await trx.unsafe(`
      SELECT id, revoked FROM oauth_access_tokens
      WHERE ${byId ? 'id' : 'token'} = ${sql.param(1)}${sql.isSqlite ? '' : ' FOR UPDATE'}
    `, [byId ? selector.id : selector.hash]) as unknown as RevokingToken[]
    const row = rows[0]
    if (!row) return
    // Raw transaction writes bypass the facade's updateTable marker. Keep
    // subsequent request reads off lagging replicas after a successful logout.
    markContextWrote()
    await trx.unsafe(`
      UPDATE oauth_refresh_tokens SET revoked = ${sql.boolTrue}
      WHERE access_token_id = ${sql.param(1)}
    `, [row.id])
    await trx.unsafe(`
      UPDATE oauth_access_tokens SET revoked = ${sql.boolTrue}, updated_at = ${sqlDateTimeLiteral()}
      WHERE id = ${sql.param(1)}
    `, [row.id])
    // Triggers may suppress an UPDATE without throwing. Success means both
    // halves are unusable, not merely that both statements returned normally.
    const remaining = await trx.unsafe(`
      SELECT id FROM oauth_access_tokens
      WHERE id = ${sql.param(1)} AND (revoked = ${sql.boolFalse} OR revoked IS NULL)
      UNION ALL
      SELECT id FROM oauth_refresh_tokens
      WHERE access_token_id = ${sql.param(2)} AND (revoked = ${sql.boolFalse} OR revoked IS NULL)
      LIMIT 1
    `, [row.id, row.id]) as unknown as TokenIdRow[]
    if (remaining.length > 0)
      throw new HttpError(500, 'Failed to revoke the token pair.')

    if (audit) await auditRevokedToken(row)
  }, { retries: 2, sqlStates: ['40001', '40P01'] })
}

/** Revoke an owner's access/refresh pairs, optionally keeping one session. */
export async function revokeTokenPairs(userId: number, ownerType: string, exceptId?: number): Promise<void> {
  const audit = identityAuditEnabled()
  await db.transaction(async (trx) => {
    const sql = sqlHelpers(getDatabaseDialect())
    const processed = new Set<string>()
    const bindings: unknown[] = [userId, ownerType]
    let where = `tokenable_id = ${sql.param(1)} AND tokenable_type = ${sql.param(2)}`

    if (exceptId !== undefined) {
      bindings.push(exceptId)
      where += ` AND id != ${sql.param(bindings.length)}`
    }

    for (;;) {
      // Lock the access rows that refreshToken() locks through its JOIN. Keep
      // already-revoked rows in this scan: a rotation may commit while we wait
      // for its old row. Rescan after locking to see that replacement too.
      // IDs can be allocated before commit, so an id > cursor scan could miss
      // a lower-ID row that becomes visible later. Locks live until commit.
      const rows = await trx.unsafe(`
        SELECT id, revoked FROM oauth_access_tokens WHERE ${where}
        ORDER BY id${sql.isSqlite ? '' : ' FOR UPDATE'}
      `, bindings) as unknown as RevokingToken[]
      const pending = rows.filter(row => !processed.has(String(row.id)))
      if (pending.length === 0) break
      // Bound parameter counts independently of the owner's session count.
      for (let offset = 0; offset < pending.length; offset += 100) {
        const batch = pending.slice(offset, offset + 100)
        const ids = batch.map(row => row.id)
        const placeholders = sql.params(...ids).sql
        await trx.unsafe(`
          UPDATE oauth_refresh_tokens SET revoked = ${sql.boolTrue}
          WHERE access_token_id IN (${placeholders})
        `, ids)
        await trx.unsafe(`
          UPDATE oauth_access_tokens SET revoked = ${sql.boolTrue}, updated_at = ${sqlDateTimeLiteral()}
          WHERE id IN (${placeholders})
        `, ids)
        // Bulk revocation promises the same postcondition as one-pair logout.
        // A trigger can suppress either UPDATE while returning successfully.
        const refreshPlaceholders = ids.map((_, index) => sql.param(ids.length + index + 1)).join(', ')
        const remaining = await trx.unsafe(`
          SELECT id FROM oauth_access_tokens
          WHERE id IN (${placeholders}) AND (revoked = ${sql.boolFalse} OR revoked IS NULL)
          UNION ALL
          SELECT id FROM oauth_refresh_tokens
          WHERE access_token_id IN (${refreshPlaceholders}) AND (revoked = ${sql.boolFalse} OR revoked IS NULL)
          LIMIT 1
        `, [...ids, ...ids]) as unknown as TokenIdRow[]
        if (remaining.length > 0)
          throw new HttpError(500, 'Failed to revoke all selected token pairs.')

        for (const row of batch) {
          if (audit) await auditRevokedToken(row)
          processed.add(String(row.id))
        }
      }
    }
  }, { retries: 2, sqlStates: ['40001', '40P01'] })
  markContextWrote()
}

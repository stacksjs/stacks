import {
  db,
  getDatabaseDialect,
  markContextWrote,
  mutationCount,
  sqlDateTime,
  sqlHelpers,
  tableExists,
} from '@stacksjs/database/runtime'

export interface OAuthAuthorizationPruneOptions {
  now?: Date
  consumedRetentionMs?: number
}

export interface OAuthAuthorizationPruneResult {
  authorizationRequests: number
  authorizationCodes: number
}

/** Delete expired OAuth browser requests and codes without touching active rows. */
export async function pruneOAuthAuthorizationArtifacts(
  options: OAuthAuthorizationPruneOptions = {},
): Promise<OAuthAuthorizationPruneResult> {
  const now = options.now ?? new Date()
  const consumedRetentionMs = options.consumedRetentionMs ?? 7 * 24 * 60 * 60 * 1000
  if (!Number.isFinite(now.getTime()))
    throw new TypeError('OAuth authorization prune time must be a valid date.')
  if (!Number.isSafeInteger(consumedRetentionMs) || consumedRetentionMs < 0)
    throw new TypeError('OAuth authorization consumed retention must be a non-negative safe integer of milliseconds.')

  const dialect = getDatabaseDialect()
  const [hasRequests, hasCodes] = await Promise.all([
    tableExists('oauth_authorization_requests', db.primary, dialect),
    tableExists('oauth_auth_codes', db.primary, dialect),
  ])
  if (!hasRequests && !hasCodes)
    return { authorizationRequests: 0, authorizationCodes: 0 }

  const sql = sqlHelpers(dialect)
  const nowSql = sqlDateTime(now)
  const consumedBeforeDate = new Date(now.getTime() - consumedRetentionMs)
  if (!Number.isFinite(consumedBeforeDate.getTime()))
    throw new TypeError('OAuth authorization consumed retention is outside the supported date range.')

  const consumedBefore = sqlDateTime(consumedBeforeDate)
  const cmp = (col: string, p: string) => dialect === 'sqlite' ? `datetime(${col}) <= datetime(${p})` : `${col} <= ${p}`
  const result = await db.transaction(async (rawTrx) => {
    const trx = rawTrx as unknown as { unsafe: (statement: string, params?: unknown[]) => Promise<unknown> }
    const requests = hasRequests
      ? await trx.unsafe(`
          DELETE FROM oauth_authorization_requests
          WHERE ${cmp('expires_at', sql.param(1))}
            OR (consumed_at IS NOT NULL AND ${cmp('consumed_at', sql.param(2))})
        `, [nowSql, consumedBefore])
      : undefined
    const codes = hasCodes
      ? await trx.unsafe(`
          DELETE FROM oauth_auth_codes
          WHERE ${cmp('expires_at', sql.param(1))}
            OR (consumed_at IS NOT NULL AND ${cmp('consumed_at', sql.param(2))})
        `, [nowSql, consumedBefore])
      : undefined
    return {
      authorizationRequests: hasRequests ? mutationCount(requests) : 0,
      authorizationCodes: hasCodes ? mutationCount(codes) : 0,
    }
  })

  if (result.authorizationRequests > 0 || result.authorizationCodes > 0)
    markContextWrote()
  return result
}

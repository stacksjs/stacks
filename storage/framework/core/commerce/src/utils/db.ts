import type { db } from '@stacksjs/database/runtime'

/**
 * A database or transaction handle accepted by commerce queries.
 * Both the top-level `db` facade and `db.transaction(trx => ...)` satisfy this type.
 */
export type CommerceDb = Parameters<Parameters<typeof db.transaction>[0]>[0]

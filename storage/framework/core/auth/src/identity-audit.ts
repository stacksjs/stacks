import { identityAuditEnabled } from '@stacksjs/config/compliance'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'

export { identityAuditEnabled }

/** Keep a database-backed auth mutation and its audit rows in one transaction. */
export function withIdentityAudit<T>(write: (enabled: boolean) => Promise<T>): Promise<T> {
  return identityAuditEnabled()
    ? db.transaction(() => write(true), sqliteWriteOptions())
    : write(false)
}

import { complianceDefault } from '@stacksjs/config/compliance'
import { config } from '@stacksjs/config/runtime'
import { db, sqliteWriteOptions } from '@stacksjs/database/runtime'

export function identityAuditEnabled(): boolean {
  return complianceDefault('identityAudit', config.auth?.identityAudit, false)
}

/** Keep a database-backed auth mutation and its audit rows in one transaction. */
export function withIdentityAudit<T>(write: (enabled: boolean) => Promise<T>): Promise<T> {
  return identityAuditEnabled()
    ? db.transaction(() => write(true), sqliteWriteOptions())
    : write(false)
}

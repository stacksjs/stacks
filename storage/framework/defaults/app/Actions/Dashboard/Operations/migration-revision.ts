import type { MigrationLedgerAudit } from '@stacksjs/database'

type LedgerState = Pick<MigrationLedgerAudit, 'entries' | 'orphans' | 'dialect' | 'gated'>

export function migrationRevision(operations: readonly unknown[], ledger: LedgerState): string {
  // A remap or a changed set of schema effects can change the repair even
  // when every migration still has the same filename and status.
  const { dialect, entries, orphans, gated } = ledger
  return new Bun.CryptoHasher('sha256')
    .update(JSON.stringify({ operations, dialect, entries, orphans, gated }))
    .digest('hex')
}

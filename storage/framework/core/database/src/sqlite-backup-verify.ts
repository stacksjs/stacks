import { Database } from 'bun:sqlite'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isBackupFileName, readBackupManifestSync } from './backup-metadata'

/**
 * Zero-copy read-only SQLite backup verifier.
 *
 * Checks the newest managed dump by timestamp in its name, even when
 * files have been copied or touched. Streams SHA-256 in
 * 64 KiB chunks against its manifest or legacy checksum, and runs read-only
 * `PRAGMA integrity_check` and `PRAGMA foreign_key_check`.
 */

export interface SqliteBackupVerificationReceipt {
  ok: boolean
  backupFile: string | null
  sha256Match: boolean
  sqliteIntegrity: string
  foreignKeyViolations?: number
  verifiedAt: string
  error?: string
}

function sqliteSha256Sync(filePath: string): string {
  const hash = createHash('sha256')
  const buf = Buffer.allocUnsafe(64 * 1024)
  const fd = openSync(filePath, 'r')

  try {
    const header = 'SQLite format 3\0'
    const length = readSync(fd, buf, 0, header.length, null)
    if (length !== header.length || buf.toString('latin1', 0, length) !== header)
      throw new Error('Backup has no valid SQLite header.')

    hash.update(buf.subarray(0, length))

    while (true) {
      const bytesRead = readSync(fd, buf, 0, buf.length, null)
      if (bytesRead <= 0)
        break

      hash.update(buf.subarray(0, bytesRead))
    }
  }
  finally {
    closeSync(fd)
  }

  return hash.digest('hex')
}

export function verifyLatestSqliteBackup(backupDir: string): SqliteBackupVerificationReceipt {
  const verifiedAt = new Date().toISOString()

  if (!existsSync(backupDir)) {
    return { ok: false, backupFile: null, sha256Match: false, sqliteIntegrity: 'missing', verifiedAt, error: 'Backup directory does not exist.' }
  }

  let files: string[]

  try {
    files = readdirSync(backupDir).sort()
  }
  catch (error) {
    return { ok: false, backupFile: null, sha256Match: false, sqliteIntegrity: 'unchecked', verifiedAt, error: String(error) }
  }

  const managed = files.findLast(name => isBackupFileName(name) && /\.sqlite\.sqlite(?:\.enc)?$/.test(name))
  // Older installations used arbitrary names with a separate checksum.
  const latest = managed ?? files.findLast(name => name.endsWith('.sqlite') && existsSync(join(backupDir, `${name}.sha256`)))
  if (!latest) {
    return { ok: false, backupFile: null, sha256Match: false, sqliteIntegrity: 'missing', verifiedAt, error: 'No managed SQLite backups found.' }
  }

  const fullPath = join(backupDir, latest)

  if (latest.endsWith('.enc')) {
    return {
      ok: false,
      backupFile: fullPath,
      sha256Match: false,
      sqliteIntegrity: 'unchecked',
      verifiedAt,
      error: `Backup ${latest} is encrypted. Use buddy db:restore-test with the backup key to verify it.`,
    }
  }

  let sha256Match = false

  try {
    const manifest = readBackupManifestSync(fullPath)
    if (manifest && (manifest.file !== latest || manifest.engine !== 'sqlite' || manifest.encrypted !== false))
      throw new Error(`The manifest does not identify ${latest} as a plain SQLite backup.`)

    const size = statSync(fullPath).size
    if (!size)
      throw new Error('SQLite backup is empty.')
    if (manifest && manifest.bytes !== size)
      throw new Error('Backup size does not match its manifest.')

    const expected = manifest?.sha256 ?? readFileSync(`${fullPath}.sha256`, 'utf8').trim().split(/\s+/)[0]
    sha256Match = expected?.toLowerCase() === sqliteSha256Sync(fullPath)
  }
  catch (error) {
    return { ok: false, backupFile: fullPath, sha256Match, sqliteIntegrity: 'unchecked', verifiedAt, error: String(error) }
  }

  let sqliteIntegrity = 'error'
  let foreignKeyViolations = 0

  try {
    const db = new Database(fullPath, { readonly: true })

    try {
      const row = db.query('PRAGMA integrity_check;').get() as Record<string, string> | null
      sqliteIntegrity = row ? Object.values(row)[0] || 'unknown' : 'unknown'
      const fkRows = db.query('PRAGMA foreign_key_check;').all() as unknown[]
      foreignKeyViolations = Array.isArray(fkRows) ? fkRows.length : 0
    }
    finally {
      db.close()
    }
  }
  catch (err) {
    return {
      ok: false,
      backupFile: fullPath,
      sha256Match,
      sqliteIntegrity: 'corrupt',
      verifiedAt,
      error: err instanceof Error ? err.message : 'Failed to open backup',
    }
  }

  const ok = sha256Match && sqliteIntegrity === 'ok' && foreignKeyViolations === 0
  return {
    ok,
    backupFile: fullPath,
    sha256Match,
    sqliteIntegrity,
    foreignKeyViolations,
    verifiedAt,
    ...(ok ? {} : { error: !sha256Match ? 'SHA-256 checksum mismatch.' : foreignKeyViolations > 0 ? `${foreignKeyViolations} foreign key violation(s) detected.` : `SQLite integrity_check returned: ${sqliteIntegrity}` }),
  }
}

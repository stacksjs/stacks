import { Database } from 'bun:sqlite'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Zero-copy read-only SQLite backup verifier.
 *
 * Inspects the newest managed `.sqlite` backup (ignoring un-checksummed
 * `pre-deploy-*` snapshots when managed backups exist), streams SHA-256 in
 * 64 KiB chunks against its `.sha256` sidecar, and runs read-only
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

function sha256FileChunkedSync(filePath: string): string {
  const hash = createHash('sha256')
  const buf = Buffer.allocUnsafe(64 * 1024)
  const fd = openSync(filePath, 'r')
  try {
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

  const allSqlite = readdirSync(backupDir).filter(name => name.endsWith('.sqlite'))
  const managedBackups = allSqlite.filter(name => !name.startsWith('pre-deploy-'))
  const candidates = managedBackups.length > 0 ? managedBackups : allSqlite

  const entries = candidates
    .map((name) => {
      const fullPath = join(backupDir, name)
      let mtimeMs = 0
      try {
        mtimeMs = statSync(fullPath).mtimeMs
      }
      catch {}
      return { name, fullPath, mtimeMs }
    })
    .sort((a, b) => {
      if (b.mtimeMs !== a.mtimeMs)
        return b.mtimeMs - a.mtimeMs
      return b.name.localeCompare(a.name)
    })

  const latest = entries[0]
  if (!latest) {
    return { ok: false, backupFile: null, sha256Match: false, sqliteIntegrity: 'missing', verifiedAt, error: 'No .sqlite backups found.' }
  }

  const fullPath = latest.fullPath
  const shaPath = `${fullPath}.sha256`
  if (!existsSync(shaPath)) {
    return {
      ok: false,
      backupFile: fullPath,
      sha256Match: false,
      sqliteIntegrity: 'unchecked',
      verifiedAt,
      error: `Latest backup ${latest.name} is missing its .sha256 sidecar checksum.`,
    }
  }

  const expected = readFileSync(shaPath, 'utf8').trim().split(/\s+/)[0] || ''
  const actual = sha256FileChunkedSync(fullPath)
  const sha256Match = expected.length === 64 && expected.toLowerCase() === actual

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
    ...(ok ? {} : { error: !sha256Match ? 'SHA-256 sidecar mismatch.' : foreignKeyViolations > 0 ? `${foreignKeyViolations} foreign key violation(s) detected.` : `SQLite integrity_check returned: ${sqliteIntegrity}` }),
  }
}

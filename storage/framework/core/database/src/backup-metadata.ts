import { readFileSync } from 'node:fs'

/** Engines a dump can be taken of. */
export type BackupEngine = 'sqlite' | 'postgres' | 'mysql'

/** Rows in each table, by the name the dump gives it. */
export type TableCounts = Record<string, number>

export interface BackupManifest {
  version: 1
  /** The dump's file name. */
  file: string
  engine: BackupEngine
  /** The database name, or a SQLite file's base name. */
  database: string
  createdAt: string
  /** The dump's size on disk. */
  bytes: number
  /** Of the file as stored: ciphertext for an encrypted dump. */
  sha256: string
  encrypted: boolean
  /** The id of the key it was encrypted with, which names the key without revealing it. */
  keyId: string | null
  tables: TableCounts
}

/** Where a dump's manifest is written: beside it, with `.json` added. */
export function manifestPath(dump: string): string {
  return `${dump}.json`
}

/** A dump's manifest, or null when it has none. Throws on one that is not a manifest. */
export function readBackupManifestSync(dump: string): BackupManifest | null {
  const path = manifestPath(dump)
  let parsed: unknown

  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return null
    if (!(error instanceof SyntaxError))
      throw error

    throw new Error(`${path} is not valid JSON.`)
  }

  const manifest = parsed as Partial<BackupManifest> | null
  const counts = manifest?.tables

  if (manifest?.version !== 1
    || typeof manifest.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(manifest.sha256)
    || typeof manifest.bytes !== 'number' || !Number.isSafeInteger(manifest.bytes) || manifest.bytes < 0
    || !counts || typeof counts !== 'object' || Array.isArray(counts)
    || !Object.values(counts).every(count => Number.isInteger(count) && (count as number) >= 0))
    throw new Error(`${path} is not a backup manifest this version of Stacks can read.`)

  return manifest as BackupManifest
}

/**
 * Does this name look like something Buddy produced?
 *
 * Uncompressed `.sql` is still recognised: dumps taken before #3079 have to
 * keep counting toward retention and stay restorable.
 */
export function isBackupFileName(name: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T[\d-]+\.(?:sqlite|postgres|mysql)\.(?:sqlite|sql|sql\.gz)(?:\.enc)?$/.test(name)
}

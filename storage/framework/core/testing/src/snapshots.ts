import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import process from 'node:process'

export type SnapshotReplacer = (key: string, value: unknown, path: string) => unknown

export interface NormalizeSnapshotOptions {
  /** Keys whose values should be replaced with `redactedPlaceholder` (default `'<REDACTED>'`). */
  redactKeys?: readonly (string | RegExp)[]
  /** Replace UUID v1-v7 substrings with `'<UUID>'`. Defaults to `true`. */
  maskUuids?: boolean
  /** Replace ISO-8601 timestamps (and `Date` objects) with `'<ISO_DATE>'`. Defaults to `true`. */
  maskIsoDates?: boolean
  /**
   * Replace ID fields (`id`, `*_id`, `*Id`) with `'<ID>'`.
   * Pass `true` for standard ID keys or an explicit list of key names. Defaults to `false`.
   */
  maskIds?: boolean | readonly string[]
  /** Recursively sort object keys lexicographically. Defaults to `true`. */
  sortKeys?: boolean
  /** Custom replacer functions invoked in order for each `(key, value, path)`. */
  customReplacers?: readonly SnapshotReplacer[]
  /** Placeholder used for redacted keys. Defaults to `'<REDACTED>'`. */
  redactedPlaceholder?: string
  /** Placeholder used for masked UUIDs. Defaults to `'<UUID>'`. */
  uuidPlaceholder?: string
  /** Placeholder used for masked ISO timestamps. Defaults to `'<ISO_DATE>'`. */
  isoDatePlaceholder?: string
  /** Placeholder used for masked IDs. Defaults to `'<ID>'`. */
  idPlaceholder?: string
}

export interface AssertMatchesSnapshotOptions {
  /** Directory storing `.snap.json` files. Defaults to `join(process.cwd(), '__snapshots__')`. */
  snapshotDir?: string
  /** Overwrite existing snapshots instead of failing on mismatch. Defaults to `UPDATE_SNAPSHOTS=1`. */
  update?: boolean
  /**
   * Normalize values before comparing/writing. Pass `false` to disable, or an
   * options object forwarded to {@link normalizeSnapshot}. Defaults to `true`.
   */
  normalize?: boolean | NormalizeSnapshotOptions
}

const UUID_REGEX = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi
const ISO_DATE_REGEX = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})\b/g

function matchesRedactKey(key: string, patterns: readonly (string | RegExp)[]): boolean {
  const lower = key.toLowerCase()

  for (const pattern of patterns) {
    if (typeof pattern === 'string') {
      if (lower === pattern.toLowerCase()) return true
    }
    else if (pattern.test(key)) {
      return true
    }
  }

  return false
}

function matchesIdKey(key: string, maskIds: boolean | readonly string[]): boolean {
  if (!maskIds) return false

  if (Array.isArray(maskIds)) {
    const lower = key.toLowerCase()
    return maskIds.some(candidate => candidate.toLowerCase() === lower)
  }

  return key === 'id' || key.endsWith('_id') || (key.length > 2 && key.endsWith('Id'))
}

function normalizeString(
  raw: string,
  opts: {
    maskUuids: boolean
    maskIsoDates: boolean
    uuidPlaceholder: string
    isoDatePlaceholder: string
  },
): string {
  let result = raw

  if (opts.maskUuids) {
    result = result.replace(UUID_REGEX, opts.uuidPlaceholder)
  }

  if (opts.maskIsoDates) {
    result = result.replace(ISO_DATE_REGEX, opts.isoDatePlaceholder)
  }

  return result
}

/**
 * Deterministically normalize dynamic values (UUIDs, ISO timestamps, redacted
 * keys, IDs, circular references, unsorted object keys) for stable snapshots.
 */
export function normalizeSnapshot(value: unknown, options: NormalizeSnapshotOptions = {}): unknown {
  const redactKeys = options.redactKeys ?? []
  const maskUuids = options.maskUuids ?? true
  const maskIsoDates = options.maskIsoDates ?? true
  const maskIds = options.maskIds ?? false
  const sortKeys = options.sortKeys ?? true
  const customReplacers = options.customReplacers ?? []
  const redactedPlaceholder = options.redactedPlaceholder ?? '<REDACTED>'
  const uuidPlaceholder = options.uuidPlaceholder ?? '<UUID>'
  const isoDatePlaceholder = options.isoDatePlaceholder ?? '<ISO_DATE>'
  const idPlaceholder = options.idPlaceholder ?? '<ID>'

  const ancestors = new Set<object>()

  function walk(current: unknown, key: string, path: string): unknown {
    if (key && redactKeys.length > 0 && matchesRedactKey(key, redactKeys)) {
      return redactedPlaceholder
    }

    let val = current

    for (const replacer of customReplacers) {
      val = replacer(key, val, path)
    }

    if (key && maskIds && matchesIdKey(key, maskIds) && (typeof val === 'number' || typeof val === 'string')) {
      return idPlaceholder
    }

    if (val === null || val === undefined) return val
    if (typeof val === 'boolean' || typeof val === 'number') return val
    if (typeof val === 'bigint') return val.toString()

    if (typeof val === 'string') {
      return normalizeString(val, { maskUuids, maskIsoDates, uuidPlaceholder, isoDatePlaceholder })
    }

    if (val instanceof Date) {
      return maskIsoDates ? isoDatePlaceholder : val.toISOString()
    }

    if (val instanceof RegExp) {
      return val.toString()
    }

    if (val instanceof Error) {
      return {
        message: normalizeString(val.message, { maskUuids, maskIsoDates, uuidPlaceholder, isoDatePlaceholder }),
        name: val.name,
      }
    }

    if (typeof val !== 'object') {
      return String(val)
    }

    if (ancestors.has(val)) {
      return '<CIRCULAR>'
    }

    ancestors.add(val)

    try {
      if (Array.isArray(val)) {
        return val.map((item, idx) => walk(item, '', `${path}[${idx}]`))
      }

      if (val instanceof Set) {
        return [...val].map((item, idx) => walk(item, '', `${path}[${idx}]`))
      }

      if (val instanceof Map) {
        const mapObj: Record<string, unknown> = {}
        const entries = [...val.entries()].map(([k, v]) => [String(k), v] as const)

        if (sortKeys) {
          entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        }

        for (const [entryKey, entryVal] of entries) {
          const childPath = path ? `${path}.${entryKey}` : entryKey
          mapObj[entryKey] = walk(entryVal, entryKey, childPath)
        }

        return mapObj
      }

      const record = val as Record<string, unknown>
      const keys = Object.keys(record)

      if (sortKeys) {
        keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      }

      const out: Record<string, unknown> = {}

      for (const propKey of keys) {
        const propVal = record[propKey]
        if (propVal === undefined) continue

        const childPath = path ? `${path}.${propKey}` : propKey
        out[propKey] = walk(propVal, propKey, childPath)
      }

      return out
    }
    finally {
      ancestors.delete(val)
    }
  }

  return walk(value, '', '$')
}

function sanitizeSnapshotName(name: string): string {
  const trimmed = name.trim()
  if (!trimmed) throw new Error('Snapshot name must be a non-empty string.')

  const cleaned = trimmed
    .replaceAll('\\', '/')
    .split('/')
    .filter(seg => seg && seg !== '.' && seg !== '..')
    .map(seg => seg.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, ''))
    .filter(Boolean)
    .join('/')
  if (!cleaned) throw new Error(`Snapshot name "${name}" produced an empty file name.`)

  return cleaned.endsWith('.snap.json') ? cleaned : `${cleaned}.snap.json`
}

function formatLineDiff(expectedText: string, actualText: string): string {
  const expectedLines = expectedText.split('\n')
  const actualLines = actualText.split('\n')
  const maxLines = Math.max(expectedLines.length, actualLines.length)
  const diff: string[] = []

  for (let i = 0; i < maxLines; i++) {
    const exp = expectedLines[i]
    const act = actualLines[i]

    if (exp === act) {
      diff.push(`  ${exp ?? ''}`)
    }
    else {
      if (exp !== undefined) diff.push(`- ${exp}`)
      if (act !== undefined) diff.push(`+ ${act}`)
    }
  }

  return diff.join('\n')
}

function shouldUpdateSnapshots(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit

  const flag = (process.env.UPDATE_SNAPSHOTS ?? '').trim().toLowerCase()
  return flag === '1' || flag === 'true' || flag === 'yes'
}

/**
 * Compare a value against a persisted `.snap.json` file, writing it on first
 * run or when `UPDATE_SNAPSHOTS=1` / `{ update: true }` is active.
 */
export function assertMatchesSnapshot(
  value: unknown,
  name: string,
  options: AssertMatchesSnapshotOptions = {},
): void {
  const snapshotDir = resolve(options.snapshotDir ?? join(process.cwd(), '__snapshots__'))
  const fileName = sanitizeSnapshotName(name)
  const snapshotPath = resolve(snapshotDir, fileName)

  const rel = relative(snapshotDir, snapshotPath)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) {
    throw new Error(`Refusing to access snapshot outside snapshotDir: ${snapshotPath}`)
  }

  const normalized = options.normalize === false
    ? value
    : normalizeSnapshot(value, typeof options.normalize === 'object' ? options.normalize : {})

  const serializedActual = `${JSON.stringify(normalized, null, 2)}\n`
  const update = shouldUpdateSnapshots(options.update)

  if (!existsSync(snapshotPath) || update) {
    mkdirSync(dirname(snapshotPath), { recursive: true })
    writeFileSync(snapshotPath, serializedActual, 'utf8')
    return
  }

  const rawExpected = readFileSync(snapshotPath, 'utf8')
  let normalizedExpected = rawExpected

  try {
    normalizedExpected = `${JSON.stringify(JSON.parse(rawExpected), null, 2)}\n`
  }
  catch {
    // Keep raw file content for diffing if the snapshot file was hand-edited.
  }

  if (normalizedExpected !== serializedActual) {
    const diff = formatLineDiff(normalizedExpected.trimEnd(), serializedActual.trimEnd())
    throw new Error(
      `Snapshot mismatch for "${name}" (${snapshotPath}):\n\n${diff}\n\n`
      + `Re-run with UPDATE_SNAPSHOTS=1 or { update: true } to update this snapshot.`,
    )
  }
}

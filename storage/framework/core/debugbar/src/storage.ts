/**
 * Request records on disk.
 *
 * Two processes collect requests: the one that renders pages and the API it
 * proxies to. The browser only ever talks to the first, so a record has to be
 * readable by a process that did not write it. A directory of JSON files is
 * the simplest thing both can reach, and it is what Laravel's debugbar does.
 *
 * There is no index. A record's id begins with its timestamp in fixed-width
 * base 36, so sorting file names sorts by age, and neither process has
 * shared state to keep in step with the other.
 */
import type { DebugbarRecord, DebugbarSummary } from './types'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { isRecordId } from './context'

export interface DebugbarStore {
  readonly directory: string
  /** Write a record. Resolves when it is on disk; never rejects. */
  write: (record: DebugbarRecord) => Promise<void>
  read: (id: string) => Promise<DebugbarRecord | null>
  /** Newest first. */
  list: (limit?: number) => Promise<Array<{ id: string, startedAt: string, summary: DebugbarSummary }>>
  clear: () => Promise<void>
  /** Delete the oldest records beyond the cap. Returns how many went. */
  prune: () => Promise<number>
  /** Resolves when every write started so far has settled. */
  flush: () => Promise<void>
}

/**
 * Create the directory and make it ignore itself.
 *
 * Records hold request data and the directory holds the sign-in token. An
 * app whose `.gitignore` predates the debugbar must not commit either.
 */
export function ensureStorageDirectory(directory: string): void {
  try {
    mkdirSync(directory, { recursive: true })
    const ignore = join(directory, '.gitignore')
    if (!existsSync(ignore))
      writeFileSync(ignore, '*\n!.gitignore\n')
  }
  catch { /* an unwritable directory means no records, not a failed boot */ }
}

const RECORD_FILE = /^([0-9a-z]{20,32})\.json$/
const STALE_TMP_MS = 60_000

export function createStore(options: { directory: string, maxRequests: number }): DebugbarStore {
  const { directory } = options
  const max = Number.isFinite(options.maxRequests) ? Math.max(1, Math.floor(options.maxRequests)) : 200
  const summaries = new Map<string, { startedAt: string, summary: DebugbarSummary }>()
  let ready: Promise<void> | undefined
  let writesSinceSweep = 0
  let knownFileCount: number | undefined
  const inFlight = new Set<Promise<unknown>>()

  function prepare(): Promise<void> {
    return ready ??= (async () => {
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, '.gitignore'), '*\n!.gitignore\n', { flag: 'wx' }).catch(() => {})
    })().catch(() => { ready = undefined })
  }

  async function recordIds(): Promise<string[]> {
    try {
      const ids: string[] = []

      for (const name of await readdir(directory)) {
        const match = RECORD_FILE.exec(name)
        if (match)
          ids.push(match[1]!)
      }

      return ids.sort()
    }
    catch {
      return []
    }
  }

  async function sweepTempFiles(maxAgeMs: number): Promise<void> {
    try {
      const now = Date.now()
      const names = await readdir(directory)
      await Promise.all(names.map(async (name) => {
        if (!/^[0-9a-z]{20,32}\.json\.\d+\.tmp$/.test(name))
          return

        const full = join(directory, name)

        if (maxAgeMs <= 0) {
          await unlink(full).catch(() => {})
          return
        }

        try {
          const info = await stat(full)
          if (now - info.mtimeMs >= maxAgeMs)
            await unlink(full).catch(() => {})
        }
        catch { /* already removed */ }
      }))
    }
    catch { /* directory absent */ }
  }

  async function prune(sweep = true): Promise<number> {
    let names: string[]

    try {
      names = await readdir(directory)
    }
    catch {
      return 0
    }

    const ids: string[] = []
    const temps: string[] = []

    for (const name of names) {
      const match = RECORD_FILE.exec(name)
      if (match)
        ids.push(match[1]!)
      else if (sweep && /^[0-9a-z]{20,32}\.json\.\d+\.tmp$/.test(name))
        temps.push(name)
    }

    ids.sort()
    const excess = ids.slice(0, Math.max(0, ids.length - max))

    if (summaries.size > max) {
      const retained = new Set(ids.slice(-max))

      for (const id of summaries.keys()) {
        if (!retained.has(id))
          summaries.delete(id)
      }
    }
    // The other process prunes too. A file it already removed is not an error.
    if (excess.length > 0) {
      await Promise.all(excess.map(id => unlink(join(directory, `${id}.json`)).catch(() => {})))
      for (const id of excess)
        summaries.delete(id)
    }

    knownFileCount = ids.length - excess.length

    if (sweep && temps.length > 0) {
      const now = Date.now()
      await Promise.all(temps.map(async (name) => {
        const full = join(directory, name)

        try {
          const info = await stat(full)
          if (now - info.mtimeMs >= STALE_TMP_MS)
            await unlink(full).catch(() => {})
        }
        catch { /* already removed */ }
      }))
    }

    return excess.length
  }

  // Keep the common case to one serialization. A custom collector can
  // return a cycle or a bigint, which must not cost the entire request.
  function encode(record: DebugbarRecord): string {
    try {
      return JSON.stringify(record)
    }
    catch {
      const collectors = Object.fromEntries(Object.entries(record.collectors).map(([name, section]) => {
        try {
          return [name, JSON.parse(JSON.stringify(section))]
        }
        catch {
          return [name, { error: 'Collector output is not JSON serializable.' }]
        }
      }))
      return JSON.stringify({ ...record, collectors })
    }
  }

  async function write(record: DebugbarRecord): Promise<void> {
    if (!isRecordId(record.id))
      return

    const run = (async () => {
      let temporary: string | undefined

      try {
        await prepare()
        const path = join(directory, `${record.id}.json`)
        // Written beside the target and renamed, so a reader in the other
        // process sees the whole record or none of it.
        temporary = `${path}.${process.pid}.tmp`
        await writeFile(temporary, encode(record))
        await rename(temporary, path)
        temporary = undefined
        summaries.set(record.id, { startedAt: record.startedAt, summary: record.summary })
        writesSinceSweep = (writesSinceSweep + 1) % 20
        // Sync with disk on first write (enforces cap across restarts / sibling
        // writers), whenever estimated file count crosses the cap, and every 20 writes.
        if (knownFileCount === undefined || knownFileCount + 1 > max || writesSinceSweep === 0)
          await prune(writesSinceSweep === 0)
        else
          knownFileCount++
      }
      catch {
        // Clean up any partial `.tmp` file left behind by a failed write/rename.
        if (temporary)
          await unlink(temporary).catch(() => {})
      }
    })()

    inFlight.add(run)
    void run.finally(() => { inFlight.delete(run) })
    return run
  }

  async function read(id: string): Promise<DebugbarRecord | null> {
    // The id becomes a file name. Nothing but an id gets that far.
    if (!isRecordId(id))
      return null

    try {
      const record = JSON.parse(await readFile(join(directory, `${id}.json`), 'utf8')) as DebugbarRecord
      return record && record.id === id ? record : null
    }
    catch {
      return null
    }
  }

  async function list(limit: number = 50): Promise<Array<{ id: string, startedAt: string, summary: DebugbarSummary }>> {
    const safeLimit = Number.isFinite(limit) ? limit : 50
    const ids = (await recordIds()).reverse().slice(0, Math.max(1, Math.min(safeLimit, max)))
    const rows: Array<{ id: string, startedAt: string, summary: DebugbarSummary }> = []

    for (const id of ids) {
      let known = summaries.get(id)

      if (!known) {
        const record = await read(id)
        if (!record)
          continue

        known = { startedAt: record.startedAt, summary: record.summary }
        summaries.set(id, known)
      }

      rows.push({ id, ...known })
    }

    if (summaries.size > max * 2) {
      const keep = new Set(ids)

      for (const id of summaries.keys()) {
        if (!keep.has(id))
          summaries.delete(id)
      }
    }

    return rows
  }

  async function clear(): Promise<void> {
    await Promise.allSettled([...inFlight])
    summaries.clear()
    knownFileCount = 0
    const ids = await recordIds()
    await Promise.all(ids.map(id => rm(join(directory, `${id}.json`), { force: true }).catch(() => {})))
    await sweepTempFiles(0)
  }

  return {
    directory,
    write,
    read,
    list,
    clear,
    prune,
    async flush() {
      while (inFlight.size > 0)
        await Promise.allSettled([...inFlight])
    },
  }
}

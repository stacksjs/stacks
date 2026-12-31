/**
 * Tamper-evident audit tables (stacksjs/stacks#3611).
 *
 * Every row of an audit table carries `chain_seq`, its place in the table's
 * chain, and `chain_hash`, a SHA-256 over the hash of the row before it and
 * the row's own values. Changing a row changes its hash, deleting one leaves a
 * gap in the sequence, and changing a hash to cover an edit breaks the link to
 * the next row. `audit_chains` holds each chain's newest position (its head)
 * and, once old rows are pruned, the position the chain now starts after (its
 * anchor).
 *
 * What this catches: an edit or deletion made by anyone who did not also
 * rewrite every later row and the head. Someone who can write to the database
 * can do that too, so the head `buddy audit-log:verify` prints is worth keeping
 * somewhere they cannot write; a later head that does not extend it shows the
 * history was rewritten.
 *
 * Three rules keep verification exact on every driver:
 *
 * - A row is hashed as the database stored it. The writer inserts it, reads it
 *   back inside the same transaction and hashes what it read, so a value the
 *   database rounds or converts (MySQL rounds a DATETIME to the second) is
 *   hashed the way every later read will see it.
 * - Values are hashed as text, and dates as ISO 8601. SQLite returns a
 *   timestamp as text, PostgreSQL as a `Date`; a 64-bit integer may arrive as
 *   a number, a string or a bigint. All read back the same way here.
 * - Appends take the head row's lock, so two writers never claim the same
 *   position, and a unique index on `chain_seq` refuses a second row there.
 */
import process from 'node:process'
import type { QueryBuilderDialect } from './dialect'
import { log } from '@stacksjs/logging/runtime'
import { indexSqlForDialect, isDuplicateColumnError, isDuplicateIndexError } from './dialect'
import { lockRow } from './row-lock'
import { parseSqlDateTime, sqlDateTime, sqlHelpers } from './sql-helpers'
import { tableExists } from './table-exists'
import { sqliteWriteOptions } from './transaction-options'
import { db, getDatabaseDialect } from './utils'

export const AUDIT_CHAINS_TABLE = 'audit_chains'

/** Bumped only if what a hash covers changes; part of every hash. */
export const AUDIT_CHAIN_VERSION = 1

export interface AuditChainColumn {
  name: string
  /** `datetime` columns are hashed as ISO 8601; everything else as text. */
  kind: 'text' | 'datetime'
  /** Omit empty values for columns added after the chain was introduced. */
  optional?: true
}

export interface AuditChainSpec {
  /** The table, which is also the chain's name. */
  table: string
  /** Its primary key. */
  key: string
  /** The columns a hash covers, in hash order. */
  columns: readonly AuditChainColumn[]
  /** When a row was written, for retention and export ranges. */
  time: { column: string, kind: 'datetime' | 'epoch-ms' }
  /** The order rows written before the chain existed are added to it in. */
  order: readonly string[]
}

const text = (name: string): AuditChainColumn => ({ name, kind: 'text' })
const optionalText = (name: string): AuditChainColumn => ({ name, kind: 'text', optional: true })

/**
 * The tables kept as chains. `activities` is not one: it is a feed, which
 * the Activity model lets an app update and `gdpr:erase` anonymizes.
 */
export const AUDIT_CHAIN_SPECS: readonly AuditChainSpec[] = Object.freeze([
  {
    // `useAudit` model changes (orm/src/traits/audit.ts).
    table: 'model_audits',
    key: 'id',
    columns: [
      text('id'), text('auditable_type'), text('auditable_id'), text('event'), text('old_values'), text('new_values'), text('user_id'),
      { name: 'created_at', kind: 'datetime' },
      optionalText('ip_address'), optionalText('user_agent'), optionalText('request_id'),
    ],
    time: { column: 'created_at', kind: 'datetime' },
    order: ['id'],
  },
  {
    // Support access to another account (auth/src/impersonation-store.ts).
    table: 'auth_privileged_audits',
    key: 'id',
    columns: [text('id'), text('session_id'), text('actor_id'), text('subject_id'), text('event'), text('occurred_at'), text('details')],
    time: { column: 'occurred_at', kind: 'epoch-ms' },
    order: ['occurred_at', 'id'],
  },
  {
    // Sign-ins, failed sign-ins, and changes to how an account signs in or
    // what it may do (auth/src/security-events.ts, stacksjs/stacks#3608).
    table: 'security_events',
    key: 'id',
    columns: [text('id'), text('event'), text('user_id'), text('actor_id'), text('ip_address'), text('user_agent'), text('request_id'), text('details'), { name: 'created_at', kind: 'datetime' }],
    time: { column: 'created_at', kind: 'datetime' },
    order: ['created_at', 'id'],
  },
])

export function auditChainSpec(table: string): AuditChainSpec {
  const spec = AUDIT_CHAIN_SPECS.find(candidate => candidate.table === table)
  if (!spec) throw new Error(`${table} is not an audit chain. Chains: ${AUDIT_CHAIN_SPECS.map(candidate => candidate.table).join(', ')}.`)

  return spec
}

/** A row's hashed values: text or null, keyed in the spec's column order. */
export type AuditChainRow = Record<string, string | null>

let cachedCreateHash: typeof import('node:crypto').createHash | undefined

function getCreateHash(): typeof import('node:crypto').createHash {
  return cachedCreateHash ??= (process.getBuiltinModule('node:crypto') as typeof import('node:crypto')).createHash
}

function sha256(input: string): string {
  return getCreateHash()('sha256').update(input).digest('hex')
}

/** The hash a chain starts from, before its first row. */
export function auditChainGenesis(chain: string): string {
  return sha256(`stacks:audit-chain:v${AUDIT_CHAIN_VERSION}:${chain}`)
}

/** A row's values as a hash covers them. */
export function canonicalAuditRow(spec: AuditChainSpec, row: Record<string, unknown>): AuditChainRow {
  const out: AuditChainRow = {}

  for (const column of spec.columns) {
    const value = row[column.name]

    if (value === null || value === undefined) {
      if (!column.optional) out[column.name] = null
    }
    else if (column.kind === 'datetime') {
      // An unreadable date still has to hash as what it is, not as null.
      out[column.name] = parseSqlDateTime(value)?.toISOString() ?? `unreadable:${String(value)}`
    }
    else {
      out[column.name] = value instanceof Date ? value.toISOString() : String(value)
    }
  }

  return out
}

/** The hash of the row at `seq`, given the hash of the row before it. */
export function auditChainHash(previous: string, chain: string, seq: number, row: AuditChainRow): string {
  return sha256(`${previous}\n${JSON.stringify({ v: AUDIT_CHAIN_VERSION, chain, seq, row })}`)
}

export type AuditChainBreakReason = 'missing' | 'edited' | 'head' | 'unreadable'

/** The first place a chain stops verifying. */
export interface AuditChainBreak {
  /** The chain position that fails. */
  seq: number
  /** The row's primary key, when there is a row there. */
  id: string | null
  reason: AuditChainBreakReason
  message: string
}

/**
 * Checks rows one at a time, in chain order, from a known position. Used on
 * the database and on an export file alike, so both mean the same thing by
 * "verifies".
 */
export class AuditChainWalker {
  checked = 0
  broken: AuditChainBreak | null = null
  private expected: number
  private previous: string

  /** `after` is the position before the first row, and `hash` its hash. */
  constructor(readonly chain: string, after: number, hash: string) {
    this.expected = after + 1
    this.previous = hash
  }

  /** The newest position that verified, and its hash. */
  get last(): { seq: number, hash: string } {
    return { seq: this.expected - 1, hash: this.previous }
  }

  push(seq: number, id: string | null, stored: unknown, row: AuditChainRow): AuditChainBreak | null {
    if (this.broken) return this.broken

    if (seq !== this.expected) {
      const message = seq > this.expected
        ? (seq === this.expected + 1 ? `Row ${this.expected} is missing.` : `Rows ${this.expected} to ${seq - 1} are missing.`)
        : `Row ${seq} appears out of order, after row ${this.expected - 1}.`
      this.broken = { seq: this.expected, id: null, reason: 'missing', message: `${this.chain}: ${message}` }
      return this.broken
    }

    const hash = auditChainHash(this.previous, this.chain, seq, row)

    if (hash !== stored) {
      this.broken = {
        seq,
        id,
        reason: 'edited',
        message: `${this.chain}: row ${seq}${id === null ? '' : ` (id ${id})`} does not match its hash. The row, or the hash of the row before it, changed after it was written.`,
      }
      return this.broken
    }

    this.previous = hash
    this.expected++
    this.checked++
    return null
  }

  /** Check the walk reached the head: the newest row and its hash. */
  end(head: { seq: number, hash: string }): AuditChainBreak | null {
    if (this.broken) return this.broken

    const last = this.expected - 1

    if (last < head.seq) {
      this.broken = {
        seq: this.expected,
        id: null,
        reason: 'missing',
        message: `${this.chain}: ${last + 1 === head.seq ? `row ${head.seq} is` : `rows ${last + 1} to ${head.seq} are`} missing from the end of the chain.`,
      }
    }
    else if (this.previous !== head.hash) {
      this.broken = { seq: head.seq, id: null, reason: 'head', message: `${this.chain}: the newest row does not match the chain head. The row or the head changed.` }
    }

    return this.broken
  }
}

export interface AuditChainHead {
  seq: number
  hash: string
  anchorSeq: number
  anchorHash: string
  /** When every row in the table was in the chain. Null while rows from before it are still being added. */
  readyAt: string | null
}

async function readHead(chain: string, connection: Parameters<typeof lockRow>[0] | null = null): Promise<AuditChainHead | null> {
  const row = connection
    ? await lockRow(connection, AUDIT_CHAINS_TABLE, { name: chain })
    : (await db.selectFrom(AUDIT_CHAINS_TABLE).selectAll().where('name', '=', chain).execute() as Array<Record<string, unknown>>)[0]
  if (!row) return null

  return {
    seq: Number(row.seq),
    hash: String(row.hash),
    anchorSeq: Number(row.anchor_seq),
    anchorHash: String(row.anchor_hash),
    readyAt: parseSqlDateTime(row.ready_at)?.toISOString() ?? null,
  }
}

function hashedColumns(spec: AuditChainSpec): string[] {
  // Read optional columns when they exist. Before the schema upgrade, the
  // same chain still verifies and can accept writes with no request context.
  if (spec.columns.some(column => column.optional))
    return ['*']

  return [...new Set([...spec.columns.map(column => column.name), spec.key, spec.time.column])]
}

const warnedUnchained = new Set<string>()

function warnUnchained(chain: string): void {
  if (warnedUnchained.has(chain)) return

  warnedUnchained.add(chain)
  log.warn(`[database] ${chain} is not a hash chain yet - run \`buddy migrate\`. Its rows are written, but cannot be verified.`)
}

/**
 * Insert an audit row as the next link of its table's chain.
 *
 * Runs in its own transaction, or as a savepoint of the caller's, so the row
 * and the head move together or not at all. The head stays locked until the
 * outermost transaction ends. Before `buddy migrate` has created the chain the
 * row is inserted as it always was, and one warning says so.
 */
export async function appendToAuditChain(table: string, values: Record<string, unknown>): Promise<{ chained: boolean }> {
  const spec = auditChainSpec(table)
  // Asked of the catalog first: a statement that fails inside the caller's
  // PostgreSQL transaction would abort it.
  if (!await tableExists(AUDIT_CHAINS_TABLE)) {
    warnUnchained(table)
    await db.insertInto(table).values(values as never).execute()
    return { chained: false }
  }

  return await db.transaction(async (tx) => {
    const head = await readHead(table, tx as never)

    if (!head) {
      warnUnchained(table)
      await db.insertInto(table).values(values as never).execute()
      return { chained: false }
    }

    const seq = head.seq + 1
    await db.insertInto(table).values({ ...values, chain_seq: seq } as never).execute()
    // Hash what was stored, not what was sent (see the module header).
    const stored = (await db.selectFrom(table).select(hashedColumns(spec) as never).where('chain_seq', '=', seq).execute() as Array<Record<string, unknown>>)[0]
    if (!stored) throw new Error(`${table}: the row just written at chain position ${seq} cannot be read back.`)

    const hash = auditChainHash(head.hash, table, seq, canonicalAuditRow(spec, stored))
    await db.updateTable(table).set({ chain_hash: hash } as never).where('chain_seq', '=', seq).execute()
    await db.updateTable(AUDIT_CHAINS_TABLE).set({ seq, hash } as never).where('name', '=', table).execute()
    return { chained: true }
  }, sqliteWriteOptions()) as { chained: boolean }
}

export function auditChainsTableSql(dialect: QueryBuilderDialect = getDatabaseDialect()): string {
  const sql = sqlHelpers(dialect)
  return `CREATE TABLE IF NOT EXISTS ${AUDIT_CHAINS_TABLE} (
    name VARCHAR(64) PRIMARY KEY,
    seq ${sql.bigInteger} NOT NULL,
    hash VARCHAR(64) NOT NULL,
    anchor_seq ${sql.bigInteger} NOT NULL,
    anchor_hash VARCHAR(64) NOT NULL,
    ready_at ${sql.nullableTimestamp},
    created_at ${sql.datetime} NOT NULL
  )`
}

/** The columns and index a chained table needs, for a table created before chains. */
export function auditChainColumnSql(table: string, dialect: QueryBuilderDialect = getDatabaseDialect()): { columns: string[], index: string } {
  const sql = sqlHelpers(dialect)
  return {
    columns: [`ALTER TABLE ${table} ADD COLUMN chain_seq ${sql.bigInteger}`, `ALTER TABLE ${table} ADD COLUMN chain_hash VARCHAR(64)`],
    // One row per position. Rows outside the chain are NULL, which a unique
    // index allows any number of on all three databases.
    index: indexSqlForDialect(`CREATE UNIQUE INDEX IF NOT EXISTS ${table}_chain_seq_unique ON ${table} (chain_seq)`, dialect),
  }
}

/**
 * Add rows that are not in the chain to it, oldest first, then mark the chain
 * ready. Only while the chain is starting: once it is ready, a row outside it
 * was written around the chain, and `buddy audit-log:verify` reports it instead.
 */
async function addExistingRows(spec: AuditChainSpec, batchSize: number): Promise<number> {
  let added = 0

  for (;;) {
    const done = await db.transaction(async (tx) => {
      const head = await readHead(spec.table, tx as never)
      if (!head || head.readyAt) return true

      let query = db.selectFrom(spec.table).select(hashedColumns(spec) as never).whereNull('chain_seq')
      for (const column of spec.order) query = query.orderBy(column, 'asc')
      const rows = await query.limit(batchSize).execute() as Array<Record<string, unknown>>

      if (!rows.length) {
        await db.updateTable(AUDIT_CHAINS_TABLE).set({ ready_at: sqlDateTime() } as never).where('name', '=', spec.table).execute()
        return true
      }

      let { seq, hash } = head

      for (const row of rows) {
        seq++
        hash = auditChainHash(hash, spec.table, seq, canonicalAuditRow(spec, row))
        await db.updateTable(spec.table).set({ chain_seq: seq, chain_hash: hash } as never).where(spec.key, '=', row[spec.key]).execute()
      }

      await db.updateTable(AUDIT_CHAINS_TABLE).set({ seq, hash } as never).where('name', '=', spec.table).execute()
      added += rows.length
      return false
    }, sqliteWriteOptions())
    if (done) return added
  }
}

/**
 * Make every audit table that exists a chain. Idempotent, so `buddy migrate`
 * runs it every time: it adds the columns and index a table lacks, starts a
 * chain that has no head, and adds the rows already in the table to a chain
 * that is still starting.
 */
export async function migrateAuditChains(options: { verbose?: boolean, batchSize?: number } = {}): Promise<{ success: boolean, error?: string, chains: Array<{ chain: string, added: number }> }> {
  const dialect = getDatabaseDialect()
  const chains: Array<{ chain: string, added: number }> = []

  try {
    await db.unsafe(auditChainsTableSql(dialect)).execute()

    for (const spec of AUDIT_CHAIN_SPECS) {
      if (!await tableExists(spec.table)) continue

      const ddl = auditChainColumnSql(spec.table, dialect)

      for (const statement of ddl.columns) {
        try {
          await db.unsafe(statement).execute()
        }
        catch (error) {
          if (!isDuplicateColumnError(error)) throw error
        }
      }

      try {
        await db.unsafe(ddl.index).execute()
      }
      catch (error) {
        if (!isDuplicateIndexError(error)) throw error
      }

      if (!await readHead(spec.table)) {
        const genesis = auditChainGenesis(spec.table)

        try {
          await db.insertInto(AUDIT_CHAINS_TABLE).values({ name: spec.table, seq: 0, hash: genesis, anchor_seq: 0, anchor_hash: genesis, ready_at: null, created_at: sqlDateTime() } as never).execute()
        }
        catch (error) {
          // Another migrate started it first.
          if (!await readHead(spec.table)) throw error
        }
      }

      const added = await addExistingRows(spec, options.batchSize ?? 500)
      if (options.verbose && added) log.info(`Added ${added} existing ${spec.table} row(s) to its hash chain`)
      chains.push({ chain: spec.table, added })
    }

    return { success: true, chains }
  }
  catch (error) {
    // The caller reports it, as for the other framework guarantees.
    return { success: false, error: error instanceof Error ? error.message : String(error), chains }
  }
}

export interface AuditChainReport {
  chain: string
  /**
   * `absent`: the table is not in this database. `unchained`: it has no chain
   * yet, so `buddy migrate` has not run since upgrading. `starting`: rows
   * written before the chain are still being added to it.
   */
  status: 'ok' | 'broken' | 'absent' | 'unchained' | 'starting'
  /** Rows verified, from the anchor. */
  checked: number
  head: { seq: number, hash: string } | null
  /** Where the chain starts once old rows are pruned: position 0 until then. */
  anchor: { seq: number, hash: string } | null
  break: AuditChainBreak | null
  /** Rows with no place in the chain: written around it, or put back after a prune. */
  outside: number
}

function emptyReport(chain: string, status: AuditChainReport['status']): AuditChainReport {
  return { chain, status, checked: 0, head: null, anchor: null, break: null, outside: 0 }
}

async function* chainRows(spec: AuditChainSpec, after: number, through: number, batchSize: number, columns: string[] = hashedColumns(spec)): AsyncGenerator<Record<string, unknown>> {
  let last = after

  for (;;) {
    const rows = await db.selectFrom(spec.table)
      .select((columns.includes('*') ? columns : [...columns, 'chain_seq', 'chain_hash']) as never)
      .where('chain_seq', '>', last)
      .where('chain_seq', '<=', through)
      .orderBy('chain_seq', 'asc')
      .limit(batchSize)
      .execute() as Array<Record<string, unknown>>
    for (const row of rows) yield row
    if (rows.length < batchSize) return

    last = Number(rows[rows.length - 1]!.chain_seq)
  }
}

function rowId(spec: AuditChainSpec, row: Record<string, unknown>): string | null {
  const id = row[spec.key]
  return id === null || id === undefined ? null : String(id)
}

/**
 * Check a chain from its anchor to its head and report the first broken
 * link. Rows appended while it runs are past the head it read, and left for
 * the next run.
 */
export async function verifyAuditChain(table: string, options: { batchSize?: number } = {}): Promise<AuditChainReport> {
  const spec = auditChainSpec(table)
  if (!await tableExists(spec.table)) return emptyReport(table, 'absent')
  if (!await tableExists(AUDIT_CHAINS_TABLE)) return emptyReport(table, 'unchained')

  const head = await readHead(table)
  if (!head) return emptyReport(table, 'unchained')

  const walker = new AuditChainWalker(table, head.anchorSeq, head.anchorHash)

  for await (const row of chainRows(spec, head.anchorSeq, head.seq, options.batchSize ?? 1000)) {
    if (walker.push(Number(row.chain_seq), rowId(spec, row), row.chain_hash, canonicalAuditRow(spec, row))) break
  }

  walker.end({ seq: head.seq, hash: head.hash })

  const sql = sqlHelpers(getDatabaseDialect())
  const counted = await db.unsafe(`SELECT COUNT(*) AS outside FROM ${table} WHERE chain_seq IS NULL OR chain_seq <= ${sql.param(1)}`, [head.anchorSeq]).execute() as Array<{ outside: unknown }>
  const outside = Number(counted[0]?.outside ?? 0)

  return {
    chain: table,
    status: !head.readyAt ? 'starting' : walker.broken || outside > 0 ? 'broken' : 'ok',
    checked: walker.checked,
    head: { seq: head.seq, hash: head.hash },
    anchor: { seq: head.anchorSeq, hash: head.anchorHash },
    break: walker.broken,
    outside,
  }
}

/** Every chain's report, in {@link AUDIT_CHAIN_SPECS} order. */
export async function verifyAuditChains(options: { batchSize?: number } = {}): Promise<AuditChainReport[]> {
  const reports: AuditChainReport[] = []
  for (const spec of AUDIT_CHAIN_SPECS) reports.push(await verifyAuditChain(spec.table, options))
  return reports
}

/** One exported row: enough to check it, and its link to the row before, without the database. */
export interface AuditChainExportLine {
  chain: string
  seq: number
  /** The hash of the row before it, or of the anchor. */
  prev: string | null
  hash: string | null
  row: AuditChainRow
}

function writtenAt(spec: AuditChainSpec, row: Record<string, unknown>): number | null {
  const value = row[spec.time.column]

  if (spec.time.kind === 'epoch-ms') {
    const at = Number(value)
    return value === null || value === undefined || !Number.isFinite(at) ? null : at
  }

  return parseSqlDateTime(value)?.getTime() ?? null
}

/**
 * The rows of a chain written from `from` (inclusive) to `to` (exclusive), in
 * chain order. The range is widened to every row between the first and last
 * of them, so the lines link to each other without a gap even where the order
 * rows were written in and the order they joined the chain differ.
 */
export async function* exportAuditChain(table: string, options: { from?: Date, to?: Date, batchSize?: number } = {}): AsyncGenerator<AuditChainExportLine> {
  const spec = auditChainSpec(table)
  if (!await tableExists(spec.table) || !await tableExists(AUDIT_CHAINS_TABLE)) return

  const head = await readHead(table)
  if (!head) return

  const batchSize = options.batchSize ?? 1000
  const from = options.from?.getTime() ?? Number.NEGATIVE_INFINITY
  const to = options.to?.getTime() ?? Number.POSITIVE_INFINITY

  let first: number | null = null
  let last: number | null = null

  for await (const row of chainRows(spec, head.anchorSeq, head.seq, batchSize, [spec.time.column])) {
    const at = writtenAt(spec, row)
    if (at === null || at < from || at >= to) continue

    const seq = Number(row.chain_seq)
    first ??= seq
    last = seq
  }

  if (first === null || last === null) return

  let prev: string | null = head.anchorHash

  if (first - 1 !== head.anchorSeq) {
    const before = (await db.selectFrom(table).select(['chain_hash'] as never).where('chain_seq', '=', first - 1).execute() as Array<{ chain_hash: unknown }>)[0]
    prev = before?.chain_hash == null ? null : String(before.chain_hash)
  }

  for await (const row of chainRows(spec, first - 1, last, batchSize)) {
    const hash = row.chain_hash == null ? null : String(row.chain_hash)
    yield { chain: table, seq: Number(row.chain_seq), prev, hash, row: canonicalAuditRow(spec, row) }
    prev = hash
  }
}

export interface AuditChainExportReport {
  chain: string
  checked: number
  /** The first and last positions in the file. */
  first: number | null
  last: { seq: number, hash: string } | null
  break: AuditChainBreak | null
}

/**
 * Check exported lines without the database: each row against its hash, and
 * each hash against the `prev` of the line after it. The first line of each
 * chain is taken as the start, so this proves the file is one unbroken piece
 * of its chain; whether that piece matches the database is what
 * {@link verifyAuditChain} answers.
 */
export function verifyAuditChainExport(lines: Iterable<string>): AuditChainExportReport[] {
  const walkers = new Map<string, { walker: AuditChainWalker, first: number }>()
  const unreadable: AuditChainExportReport[] = []
  let number = 0

  for (const raw of lines) {
    number++
    if (!raw.trim()) continue

    let line: AuditChainExportLine

    try {
      line = JSON.parse(raw) as AuditChainExportLine
      if (typeof line.chain !== 'string' || !Number.isSafeInteger(line.seq) || !line.row || typeof line.row !== 'object') throw new Error('not an export line')
    }
    catch {
      unreadable.push({ chain: '', checked: 0, first: null, last: null, break: { seq: 0, id: null, reason: 'unreadable', message: `Line ${number} is not an audit export line.` } })
      continue
    }

    let entry = walkers.get(line.chain)

    if (!entry) {
      entry = { walker: new AuditChainWalker(line.chain, line.seq - 1, line.prev ?? ''), first: line.seq }
      walkers.set(line.chain, entry)

      if (line.prev === null) {
        entry.walker.broken = { seq: line.seq, id: null, reason: 'missing', message: `${line.chain}: the row before ${line.seq} was missing when this was exported.` }
        continue
      }
    }

    const row = line.row as Record<string, unknown>
    const id = row.id === null || row.id === undefined ? null : String(row.id)
    entry.walker.push(line.seq, id, line.hash, line.row)
  }

  return [
    ...[...walkers.values()].map(({ walker, first }) => ({
      chain: walker.chain,
      checked: walker.checked,
      first,
      last: walker.checked ? walker.last : null,
      break: walker.broken,
    })),
    ...unreadable,
  ]
}

export interface AuditChainPruneResult {
  chain: string
  /** Rows deleted. */
  pruned: number
  /** Where the chain now starts. Null for a table that is not a chain. */
  anchor: { seq: number, hash: string } | null
  /** Pruning stopped here instead of deleting a row that does not verify. */
  stopped: AuditChainBreak | null
}

/**
 * Delete rows written before `before`, from the start of the chain, and move
 * the anchor to the last one deleted so the rest still verifies.
 *
 * Rows go in chain order and only while each verifies: a row that does not is
 * the evidence, and pruning stops in front of it. A row written before the
 * cutoff but placed after a newer one waits until that one is old too.
 */
export async function pruneAuditChain(table: string, options: { before: Date, batchSize?: number }): Promise<AuditChainPruneResult> {
  const spec = auditChainSpec(table)
  const cutoff = options.before.getTime()
  if (!Number.isFinite(cutoff)) throw new RangeError('pruneAuditChain needs a valid date')

  const batchSize = options.batchSize ?? 500
  if (!await tableExists(spec.table)) return { chain: table, pruned: 0, anchor: null, stopped: null }

  const old = (row: Record<string, unknown>): boolean => {
    const at = writtenAt(spec, row)
    return at !== null && at < cutoff
  }

  const unchained = async (): Promise<number> => {
    // Rows outside the chain (none, normally) go by age alone.
    const rows = await db.selectFrom(spec.table).select([spec.key, spec.time.column] as never).whereNull('chain_seq').execute() as Array<Record<string, unknown>>
    let removed = 0
    for (const row of rows.filter(old))
      removed += Number(await db.deleteFrom(spec.table).where(spec.key, '=', row[spec.key]).whereNull('chain_seq').execute()) || 0
    return removed
  }

  if (!await tableExists(AUDIT_CHAINS_TABLE) || !await readHead(table))
    return { chain: table, pruned: await unchained(), anchor: null, stopped: null }

  let pruned = 0
  let stopped: AuditChainBreak | null = null
  let anchor: { seq: number, hash: string } | null = null

  for (;;) {
    const more = await db.transaction(async (tx) => {
      const head = (await readHead(table, tx as never))!
      anchor = { seq: head.anchorSeq, hash: head.anchorHash }
      const walker = new AuditChainWalker(table, head.anchorSeq, head.anchorHash)
      let through: { seq: number, hash: string } | null = null
      let full = 0

      for await (const row of chainRows(spec, head.anchorSeq, head.seq, batchSize)) {
        full++
        if (!old(row)) break

        if (walker.push(Number(row.chain_seq), rowId(spec, row), row.chain_hash, canonicalAuditRow(spec, row))) {
          stopped = walker.broken
          break
        }

        through = walker.last
        if (full >= batchSize) break
      }

      if (!through) return false

      const removed = await db.deleteFrom(table).where('chain_seq', '>', head.anchorSeq).where('chain_seq', '<=', through.seq).execute()
      await db.updateTable(AUDIT_CHAINS_TABLE).set({ anchor_seq: through.seq, anchor_hash: through.hash } as never).where('name', '=', table).execute()
      pruned += Number(removed) || 0
      anchor = through
      return !stopped && full >= batchSize
    }, sqliteWriteOptions())
    if (!more) break
  }

  pruned += await unchained()
  return { chain: table, pruned, anchor, stopped }
}

/** {@link pruneAuditChain} for every chain. `retentionDays` of 0 keeps everything. */
export async function pruneAuditChains(options: { retentionDays: number, now?: Date, batchSize?: number }): Promise<AuditChainPruneResult[]> {
  if (!Number.isFinite(options.retentionDays) || options.retentionDays < 0) throw new RangeError('retentionDays must be zero or more')
  if (options.retentionDays === 0) return []

  const before = new Date((options.now ?? new Date()).getTime() - options.retentionDays * 86_400_000)
  const results: AuditChainPruneResult[] = []
  for (const spec of AUDIT_CHAIN_SPECS) results.push(await pruneAuditChain(spec.table, { before, batchSize: options.batchSize }))
  return results
}

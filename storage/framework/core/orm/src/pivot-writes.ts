import type { ResolvedOrmRelation } from './relations-runtime'
import { db, getDatabaseDialect, readCommittedTransactionOptions, sqlDateTime, sqlHelpers } from '@stacksjs/database/runtime'
import { settle, wait } from '@stacksjs/query-builder'
import { snakeCase } from '@stacksjs/strings'
import { quoteSqlIdent } from './relations-runtime'

export type PivotId = string | number | bigint
export type PivotValues = Readonly<Record<string, unknown>>
export type PivotIds = PivotId | readonly PivotId[]
export type PivotRecords = PivotId | ReadonlyArray<PivotId | (PivotValues & { id: PivotId })> | Readonly<Record<string, PivotValues>>

export interface PivotChanges {
  attached: PivotId[]
  detached: PivotId[]
  updated: PivotId[]
}

export interface PivotWrites {
  attach: (ids: PivotRecords, extra?: PivotValues) => number
  detach: (ids?: PivotIds | null) => number
  sync: (ids: PivotRecords) => PivotChanges
  syncWithoutDetaching: (ids: PivotRecords) => PivotChanges
  toggle: (ids: PivotIds) => { attached: PivotId[], detached: PivotId[] }
}

interface PivotRecord {
  id: PivotId
  values: PivotValues
}

function isPivotId(id: unknown): id is PivotId {
  return (typeof id === 'string' && id.length > 0) || typeof id === 'bigint' || (typeof id === 'number' && Number.isSafeInteger(id))
}

function pivotRecords(input: PivotRecords, extra?: PivotValues): Map<string, PivotRecord> {
  const rows = new Map<string, PivotRecord>()
  const add = (id: unknown, values: PivotValues) => {
    if (!isPivotId(id))
      throw new TypeError('Pivot records require a related model ID.')

    rows.set(String(id), { id, values: { ...extra, ...values } })
  }
  if (isPivotId(input))
    add(input, {})
  else if (Array.isArray(input)) {
    for (const value of input) {
      if (value && typeof value === 'object') {
        const { id, ...fields } = value
        add(id, fields)
      }
      else {
        add(value, {})
      }
    }
  }
  else {
    for (const [id, values] of Object.entries(input))
      add(id, values)
  }

  return rows
}

export function createPivotWrites(parentTable: string, id: unknown, relation: ResolvedOrmRelation, invalidate: () => void): PivotWrites {
  const dialect = getDatabaseDialect()
  const sql = sqlHelpers(dialect)
  const quote = (field: string) => quoteSqlIdent(field, dialect)
  const table = quote(relation.pivotTable!)
  const parentColumn = quote(relation.pivotFkParent!)
  const relatedColumn = quote(relation.pivotFkRelated!)

  function validateFields(values: PivotValues): Record<string, unknown> {
    return Object.fromEntries(Object.entries(values).map(([name, value]) => {
      const field = snakeCase(name)
      const isKey = field === relation.pivotFkParent || field === relation.pivotFkRelated || field === 'id'
      const timestamp = relation.pivotTimestamps && (field === 'created_at' || field === 'updated_at')
      if (isKey || (!timestamp && relation.pivotWritableColumns && !relation.pivotWritableColumns.includes(field)))
        throw new Error(`Column '${name}' cannot be written on the '${relation.name}' pivot.`)

      quote(field)
      return [field, value]
    }))
  }

  function change(operation: 'attach' | 'detach' | 'sync' | 'merge' | 'toggle', input?: PivotRecords, extra?: PivotValues) {
    if (!isPivotId(id))
      throw new Error('Save the parent model before changing its pivot.')

    const selected = input === undefined ? undefined : pivotRecords(input, extra)

    if (selected) {
      for (const row of selected.values())
        row.values = validateFields(row.values)
    }

    const transaction = db.transaction(() => settle(function* () {
      const lock = sql.isPostgres || sql.isMysql ? ' FOR UPDATE' : ''
      const parents = yield* wait(db.unsafe(`SELECT 1 FROM ${quote(parentTable)} WHERE ${quote(relation.localKey)} = ${sql.param(1)}${lock}`, [id]).execute())
      if (!parents.length)
        throw new Error('Save the parent model before changing its pivot.')

      const rows = yield* wait(db.unsafe(`SELECT ${relatedColumn} AS related_id FROM ${table} WHERE ${parentColumn} = ${sql.param(1)}`, [id]).execute())
      const existing = new Map(rows.filter(row => isPivotId(row.related_id)).map(row => [String(row.related_id), row.related_id as PivotId]))
      const changes: PivotChanges = { attached: [], detached: [], updated: [] }
      for (const [key, currentId] of existing) {
        const remove = operation === 'sync' ? !selected?.has(key)
          : operation === 'detach' || operation === 'toggle' ? !selected || selected.has(key)
            : false

        if (remove) {
          yield* wait(db.unsafe(`DELETE FROM ${table} WHERE ${parentColumn} = ${sql.param(1)} AND ${relatedColumn} = ${sql.param(2)}`, [id, currentId]).execute())
          changes.detached.push(currentId)
        }
      }
      if (operation !== 'detach') {
        const now = relation.pivotTimestamps ? sqlDateTime() : undefined

        for (const [key, record] of selected ?? []) {
          if (!existing.has(key)) {
            const fields = { ...(now && { created_at: now, updated_at: now }), ...record.values, [relation.pivotFkParent!]: id, [relation.pivotFkRelated!]: record.id }
            const params = sql.params(...Object.values(fields))
            yield* wait(db.unsafe(`INSERT INTO ${table} (${Object.keys(fields).map(quote).join(', ')}) VALUES (${params.sql})`, params.values).execute())
            changes.attached.push(record.id)
          }
          else if ((operation === 'sync' || operation === 'merge') && Object.keys(record.values).length > 0) {
            const fields = { ...(now && { updated_at: now }), ...record.values }
            const values = Object.values(fields)
            const updates = Object.keys(fields).map((field, index) => `${quote(field)} = ${sql.param(index + 1)}`)
            yield* wait(db.unsafe(`UPDATE ${table} SET ${updates.join(', ')} WHERE ${parentColumn} = ${sql.param(values.length + 1)} AND ${relatedColumn} = ${sql.param(values.length + 2)}`, [...values, id, record.id]).execute())
            changes.updated.push(record.id)
          }
        }
      }
      return changes
    }), readCommittedTransactionOptions())
    return settle(function* () {
      const changes = yield* wait(transaction)
      invalidate()
      return changes
    })
  }

  return {
    attach: (ids: PivotRecords, extra?: PivotValues) => settle(function* () { return (yield* wait(change('attach', ids, extra))).attached.length }),
    detach: (ids?: PivotIds | null) => settle(function* () { return (yield* wait(change('detach', ids ?? undefined))).detached.length }),
    sync: (ids: PivotRecords) => change('sync', ids),
    syncWithoutDetaching: (ids: PivotRecords) => change('merge', ids),
    toggle: (ids: PivotIds) => settle(function* () {
      const { attached, detached } = yield* wait(change('toggle', ids))
      return { attached, detached }
    }),
  }
}

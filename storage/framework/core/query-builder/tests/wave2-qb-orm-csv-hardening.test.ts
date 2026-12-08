import { describe, expect, it } from 'bun:test'
import { keysetPage } from '../src/keyset-pagination'
import { buildExistsSqlExpression } from '../src/with-exists'
import { filterFillable } from '../../orm/src/auto-crud'
import { formatDelimitedCell, importRecordsStream, neutralizeFormulaCell } from '../../orm/src/data-transfer'
import { csvCell } from '../../strings/src/csv'
import { builtInCasters } from '../../orm/src/casts'
import { buildRelationExistsClause } from '../../orm/src/relations-runtime'
import { registerModel } from '@stacksjs/query-builder'

describe('Wave 2 Query Builder, ORM & CSV Hardening (#85, #86, #87, #89, #90, #94, #95)', () => {
  it('#85: keysetPage omits CASE WHEN on non-nullable tie-breakers/columns and quotes identifiers', async () => {
    const orderByRawCalls: string[] = []
    const orderByCalls: Array<[string, string]> = []
    const whereCalls: Array<{ sql: string, parameters: unknown[] }> = []

    const makeQ = (rows: Array<{ id: number }>) => ({
      where(frag: { sql: string, parameters: unknown[] }) { whereCalls.push(frag); return this },
      orderBy(col: string, dir: 'asc' | 'desc') { orderByCalls.push([col, dir]); return this },
      orderByRaw(frag: any) { orderByRawCalls.push(String(frag?.sql ?? frag?.__sql ?? frag)); return this },
      limit() { return this },
      async execute() { return rows },
    })

    const p1 = await keysetPage(makeQ([{ id: 10 }, { id: 9 }, { id: 8 }]), {
      order: [{ column: 'id', direction: 'desc' }],
      perPage: 2,
      scope: 'items',
    })
    // Single PK tie-breaker defaults to non-nullable: zero CASE WHEN expressions!
    expect(orderByRawCalls).toHaveLength(0)
    expect(orderByCalls).toEqual([['id', 'desc']])
    expect(p1.next_cursor).toBeTruthy()

    await keysetPage(makeQ([{ id: 8 }]), {
      order: [{ column: 'id', direction: 'desc' }],
      perPage: 2,
      cursor: p1.next_cursor,
      scope: 'items',
    })
    // Quoted identifier & no `OR id IS NULL` on non-nullable column
    expect(whereCalls[0]!.sql).toContain('"id" < ?')
    expect(whereCalls[0]!.sql).not.toContain('IS NULL')
  })

  it('#86: buildExistsSqlExpression aliases self-referencing inner tables to avoid tautological correlation', () => {
    const sql = buildExistsSqlExpression('categories', {
      type: 'hasMany',
      relatedTable: 'categories',
      foreignKey: 'parent_id',
      localKey: 'id',
    }, 'children_exists', 'sqlite')

    expect(sql).toContain('FROM "categories" AS "categories_exists_sub"')
    expect(sql).toContain('"categories_exists_sub"."parent_id" = "categories"."id"')
  })

  it('#87: filterFillable uses Object.hasOwn() and ignores inherited Object.prototype properties', () => {
    const proto = { name: 'inherited-evil', toString: () => 'x' }
    const body = Object.create(proto) as Record<string, unknown>
    body.title = 'own-value'

    const filtered = filterFillable(body, ['name', 'title', 'toString'])
    expect(filtered).toEqual({ title: 'own-value' })
    expect(Object.hasOwn(filtered, 'name')).toBe(false)
    expect(Object.hasOwn(filtered, 'toString')).toBe(false)
  })

  it('#89 & #90: CSV formula neutralization handles leading spaces/control chars & custom toString objects; NDJSON streams cleanly in O(N)', async () => {
    expect(neutralizeFormulaCell(' =CMD("calc")')).toBe(`' =CMD("calc")`)
    expect(neutralizeFormulaCell('\u0001+1+1')).toBe(`'\u0001+1+1`)
    expect(formatDelimitedCell('  =SUM(A1)', ',', true)).toBe(`'  =SUM(A1)`)
    // Numeric negatives stay numeric
    expect(formatDelimitedCell(-42.5, ',', true)).toBe('-42.5')
    expect(csvCell(-42.5)).toBe('-42.5')
    // Custom object whose toString() produces a formula trigger is neutralized
    const formulaObj = { toString: () => '=HYPERLINK("http://evil")' }
    expect(csvCell(formulaObj)).toStartWith(`"'=HYPERLINK`)
    expect(csvCell('  @SUM(1,2)')).toBe(`"'  @SUM(1,2)"`)

    // Streaming NDJSON with many lines
    const lines = Array.from({ length: 200 }, (_, i) => JSON.stringify({ id: i + 1, name: `Row ${i + 1}` })).join('\n')
    const imported: Record<string, unknown>[] = []
    const summary = await importRecordsStream(lines, {
      format: 'ndjson',
      batchSize: 50,
      insertBatch: async (batch) => { imported.push(...batch) },
    })
    expect(summary.imported).toBe(200)
    expect(imported).toHaveLength(200)
  })

  it('#94: jsonParseFailureSeen is bounded and boolean cast handles truthy/falsy cleanly', () => {
    const origError = console.error
    console.error = () => {}
    try {
      for (let i = 0; i < 1200; i++) {
        expect(builtInCasters.json.get(`{broken-${i}`)).toBeNull()
      }
    }
    finally {
      console.error = origError
    }
    expect(builtInCasters.boolean.get(1)).toBe(true)
    expect(builtInCasters.boolean.get(0)).toBe(false)
    expect(builtInCasters.boolean.set(true)).toBe(1)
    expect(builtInCasters.boolean.set(false)).toBe(0)
  })

  it('#95: 3-level self-referencing buildRelationExistsClause generates distinct aliases at every depth', () => {
    const def: any = {
      name: 'W2Category',
      table: 'w2_categories',
      primaryKey: 'id',
      belongsTo: [{ model: 'W2Category', foreignKey: 'parent_id', relationName: 'parent' }],
    }
    registerModel('W2Category', { definition: def, table: 'w2_categories', primaryKey: 'id' } as any)

    const clause = buildRelationExistsClause(def, 'parent.parent.parent')
    expect(clause.sql).toContain('w2_categories_rel_1')
    expect(clause.sql).toContain('w2_categories_rel_2')
    expect(clause.sql).toContain('w2_categories_rel_3')
  })
})

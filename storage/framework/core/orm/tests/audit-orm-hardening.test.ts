import { afterEach, describe, expect, it } from 'bun:test'
import { registerModel } from '@stacksjs/query-builder'
import { buildRelationExistsClause, touchParents } from '../src/relations-runtime'
import { Tenancy } from '../src/tenancy'

afterEach(() => {
  Tenancy.clear()
})

describe('ORM relations-runtime & tenancy hardening', () => {
  it('Tenancy.clear() inside an AsyncLocalStorage scope does not wipe fallbackTenantId', () => {
    Tenancy.set('global-tenant')
    expect(Tenancy.current()).toBe('global-tenant')

    Tenancy.run('scoped-tenant', () => {
      expect(Tenancy.current()).toBe('scoped-tenant')
      Tenancy.clear()
      expect(Tenancy.current()).toBeNull()
    })

    // Global fallback tenant must still be intact outside the cleared scope
    expect(Tenancy.current()).toBe('global-tenant')
  })

  it('buildRelationExistsClause qualifies constraint columns on self-referencing relations', () => {
    const commentDef: Record<string, any> = {
      name: 'AuditSelfComment',
      table: 'audit_self_comments',
      primaryKey: 'id',
      hasMany: [
        { model: 'AuditSelfComment', foreignKey: 'parent_id', localKey: 'id' },
      ],
    }
    const fakeModel = {
      definition: commentDef,
      query() {
        const clauses: string[] = []
        const params: unknown[] = []
        const qb: Record<string, any> = {
          where(col: string, val: unknown) {
            clauses.push(`"${col}" = ?`)
            params.push(val)
            return qb
          },
          toSql() {
            return { sql: `SELECT * FROM "audit_self_comments" WHERE ${clauses.join(' AND ')}`, params }
          },
        }
        return qb
      },
    }
    registerModel('AuditSelfComment', fakeModel)

    const clause = buildRelationExistsClause(commentDef, 'auditSelfComments', {
      callback: (q: any) => q.where('status', 'approved'),
    })

    // Self-reference alias is `audit_self_comments_rel_1`; constraint column `status` MUST be qualified to it!
    expect(clause.sql).toContain('"audit_self_comments_rel_1"."status" = ?')
    expect(clause.params).toEqual(['approved'])
  })

  it('touchParents() terminates cleanly on cyclic touches graphs without infinite recursion', async () => {
    const visitedReads: string[] = []
    const defA: Record<string, any> = {
      name: 'CycleA',
      table: 'cycle_a',
      primaryKey: 'id',
      touches: ['cycleB'],
      belongsTo: [{ model: 'CycleB', foreignKey: 'b_id', localKey: 'id' }],
    }
    const defB: Record<string, any> = {
      name: 'CycleB',
      table: 'cycle_b',
      primaryKey: 'id',
      touches: ['cycleA'],
      belongsTo: [{ model: 'CycleA', foreignKey: 'a_id', localKey: 'id' }],
    }

    const rowA = { id: 1, b_id: 2 }
    const rowB = { id: 2, a_id: 1 }

    registerModel('CycleA', {
      definition: defA,
      find: async (id: number) => {
        visitedReads.push(`A:${id}`)
        return rowA
      },
    })
    registerModel('CycleB', {
      definition: defB,
      find: async (id: number) => {
        visitedReads.push(`B:${id}`)
        return rowB
      },
    })

    // Pass a pre-populated visited set containing B:2 to verify cycle short-circuiting without needing DB tables
    const visited = new Set<string>(['cycle_b:2'])
    await touchParents(defA, rowA, visited)
    expect(visited.has('cycle_a:1')).toBe(true)
    expect(visitedReads).toEqual([])
  })
})

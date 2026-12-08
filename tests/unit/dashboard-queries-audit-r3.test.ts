import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { searchColumnsFor } from '../../storage/framework/defaults/app/Actions/Dashboard/Models/ModelShowAction'
import { redactAuditPayload } from '../../storage/framework/defaults/app/Actions/Dashboard/Operations/AppAuditIndexAction'

const ROOT = join(import.meta.dir, '../..')

function readFile(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8')
}

describe('Phase 2b: query safety, audit redaction, pagination bounds, and search', () => {
  it('derives searchable text columns from model schema even when the newest row has NULL values', () => {
    const sample = {
      id: 1,
      name: 'Alpha',
      description: null,
      notes: undefined,
      total_amount: 1999,
      created_at: '2026-01-01T00:00:00Z',
    }
    const Model = {
      attributes: {
        name: { validation: { rule: { name: 'string' } } },
        description: { validation: { rule: { name: 'string' } } },
        notes: { type: 'text' },
        totalAmount: { validation: { rule: { name: 'number' } } },
      },
    }

    const columns = searchColumnsFor(Object.keys(sample), sample, Model)
    expect(columns).toEqual(['name', 'description', 'notes'])
  })

  it('redacts sensitive columns recursively from application audit payloads', () => {
    const redacted = redactAuditPayload({
      email: 'chris@stacksjs.com',
      password: 'plain',
      password_hash: 'hash',
      twoFactorSecret: 'TOTP123',
      nested: {
        webhook_secret: 'whsec_123',
        displayName: 'Chris',
        otpCode: '999999',
      },
    }) as Record<string, any>

    expect(redacted.email).toBe('chris@stacksjs.com')
    expect(redacted.password).toBe('[REDACTED]')
    expect(redacted.password_hash).toBe('[REDACTED]')
    expect(redacted.twoFactorSecret).toBe('[REDACTED]')
    expect(redacted.nested.webhook_secret).toBe('[REDACTED]')
    expect(redacted.nested.otpCode).toBe('[REDACTED]')
    expect(redacted.nested.displayName).toBe('Chris')
  })

  it('enforces bounded job pagination, LIKE escaping, sortable validation, SQL batch paging, and async dependency cache', () => {
    const jobList = readFile('storage/framework/defaults/app/Actions/Dashboard/Jobs/job-list.ts')
    expect(jobList).toContain('MAX_JOB_LIST_WINDOW')
    // A db builder's whereRaw takes one fragment and refuses a separate
    // binding, so the escaped LIKE is built once, in lowerLike.
    expect(jobList).toContain("lowerLike(asText('queue', dialect), pattern)")
    expect(jobList).not.toMatch(/whereRaw\([^)]*\?[^)]*,/i)
    expect(readFile('storage/framework/defaults/app/Actions/Dashboard/Content/content-list.ts')).toContain("ESCAPE '!'")

    const modelOptions = readFile('storage/framework/defaults/app/Actions/Dashboard/Models/ModelOptionsAction.ts')
    expect(modelOptions).toContain("ESCAPE '!'")
    expect(modelOptions).toContain('containsPattern(q)')

    const modelShow = readFile('storage/framework/defaults/app/Actions/Dashboard/Models/ModelShowAction.ts')
    expect(modelShow).toContain('sortableSet.has(requestedSort)')

    const modelExport = readFile('storage/framework/defaults/app/Actions/Dashboard/Models/ModelExportAction.ts')
    expect(modelExport).toContain('sortableSet.has(requestedSort)')

    const appAudit = readFile('storage/framework/defaults/app/Actions/Dashboard/Operations/AppAuditIndexAction.ts')
    expect(appAudit).toContain('cachedComputation')
    expect(appAudit).toContain("'Cache-Control': 'private, no-store'")

    const batchIndex = readFile('storage/framework/defaults/app/Actions/Dashboard/Queue/BatchIndexAction.ts')
    expect(batchIndex).toContain("selectFrom('job_batches')")
    expect(batchIndex).toContain('.offset(offset)')

    const auditIndex = readFile('storage/framework/defaults/app/Actions/Dashboard/Operations/AuditIndexAction.ts')
    expect(auditIndex).toContain('new Map<string, string>()')

    const globalSearch = readFile('storage/framework/defaults/app/Actions/Dashboard/Search/GlobalSearchAction.ts')
    expect(globalSearch).toContain('if (q.length < 2)')
    expect(globalSearch).toContain('`${model.slug}-${String(row[model.primaryKey]')

    const depIndex = readFile('storage/framework/defaults/app/Actions/Dashboard/Library/DependencyIndexAction.ts')
    expect(depIndex).toContain('new Set<string>()')
    expect(depIndex).toContain('await stat(lockPath)')
    expect(depIndex).not.toContain('readFileSync')
  })
})

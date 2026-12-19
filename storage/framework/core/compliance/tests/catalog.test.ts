import { describe, expect, it } from 'bun:test'
import {
  allRegisteredComplianceCheckIds,
  buildCriteriaCoverage,
  CLOUD_COMPLIANCE_CHECKS,
  COMPLIANCE_CHECKS,
  COMPLIANCE_CRITERIA_CATALOG,
  COMPLIANCE_PERSONNEL_TASKS,
  COMPLIANCE_POLICIES,
  COMPLIANCE_RISK_CATALOG,
  detectSubprocessorCatalog,
  evaluateRiskRegister,
  renderPolicyTemplate,
} from '../src/index'
import type { ComplianceCheckResult } from '../src/types'

function mockResult(id: string, status: 'pass' | 'fail' | 'manual', soc2: string[] = [], hipaa: string[] = [], gdpr: string[] = []): ComplianceCheckResult {
  return {
    id,
    title: id,
    status,
    soc2,
    hipaa,
    gdpr,
    detail: `status: ${status}`,
    fix: status === 'pass' ? null : 'fix it',
  }
}

describe('Compliance Governance Library & Catalog', () => {
  it('references only valid check IDs in every policy and risk entry', () => {
    const validIds = allRegisteredComplianceCheckIds()

    for (const policy of COMPLIANCE_POLICIES) {
      expect(policy.sections.length).toBeGreaterThanOrEqual(3)
      expect(policy.keyRequirements.length).toBeGreaterThanOrEqual(3)
      for (const checkId of policy.relatedChecks) {
        expect(validIds.has(checkId)).toBe(true)
      }
    }

    for (const risk of COMPLIANCE_RISK_CATALOG) {
      for (const checkId of risk.mitigatingChecks) {
        expect(validIds.has(checkId)).toBe(true)
      }
      for (const policyId of risk.relatedPolicies) {
        expect(COMPLIANCE_POLICIES.some(p => p.id === policyId)).toBe(true)
      }
    }
  })

  it('catalogues every SOC 2, HIPAA, and GDPR criterion referenced by app and cloud checks', () => {
    const allChecks = [...COMPLIANCE_CHECKS, ...CLOUD_COMPLIANCE_CHECKS]
    const catalogKey = new Set(COMPLIANCE_CRITERIA_CATALOG.map(c => `${c.standard}:${c.code}`))

    for (const check of allChecks) {
      for (const code of check.soc2)
        expect(catalogKey.has(`soc2:${code}`)).toBe(true)
      for (const code of check.hipaa)
        expect(catalogKey.has(`hipaa:${code}`)).toBe(true)
      for (const code of check.gdpr)
        expect(catalogKey.has(`gdpr:${code}`)).toBe(true)
    }

    expect(COMPLIANCE_PERSONNEL_TASKS.length).toBeGreaterThanOrEqual(8)
  })

  it('renders ready-to-adopt Markdown policy templates with organization details and criteria', () => {
    const policy = COMPLIANCE_POLICIES.find(p => p.id === 'access-control-policy')!
    const md = renderPolicyTemplate(policy, {
      appName: 'Acme Health',
      companyName: 'Acme Corp',
      effectiveDate: '2026-12-17',
    })

    expect(md).toContain('# Access Control & Least Privilege Policy')
    expect(md).toContain('Acme Corp (Acme Health)')
    expect(md).toContain('2026-12-17')
    expect(md).toContain('CC6.1')
    expect(md).toContain('164.312(d)')
    expect(md).toContain('Art. 32(1)(b)')
    expect(md).toContain('`mfa`')
    expect(md).toContain('## Policy Approval & Revision History')
  })

  it('computes criteria coverage status from live check results', () => {
    const results: ComplianceCheckResult[] = [
      mockResult('mfa', 'pass', ['CC6.1'], ['164.312(d)'], ['Art. 32(1)(b)']),
      mockResult('hsts', 'fail', ['CC6.7'], ['164.312(e)(1)'], ['Art. 32(1)(a)']),
      mockResult('access-review', 'manual', ['CC6.2'], ['164.308(a)(4)(ii)(C)'], ['Art. 32(4)']),
    ]

    const coverage = buildCriteriaCoverage(results)
    const cc61 = coverage.find(c => c.standard === 'soc2' && c.code === 'CC6.1')
    const cc67 = coverage.find(c => c.standard === 'soc2' && c.code === 'CC6.7')
    const cc62 = coverage.find(c => c.standard === 'soc2' && c.code === 'CC6.2')
    const cc92 = coverage.find(c => c.standard === 'soc2' && c.code === 'CC9.2')

    expect(cc61?.status).toBe('covered')
    expect(cc67?.status).toBe('attention')
    expect(cc62?.status).toBe('manual')
    expect(cc92?.status).toBe('policy-only')
    expect(cc92?.policyIds).toContain('vendor-risk-management-policy')
  })

  it('evaluates risk register dynamically against live mitigating check results', () => {
    const results: ComplianceCheckResult[] = [
      mockResult('mfa', 'pass'),
      mockResult('password-policy', 'pass'),
      mockResult('idle-timeout', 'pass'),
      mockResult('session-lifetime', 'pass'),
      mockResult('app-key', 'pass'),
      mockResult('env-encrypted', 'fail'),
      mockResult('hsts', 'pass'),
      mockResult('database-tls', 'pass'),
      mockResult('security-headers', 'pass'),
      mockResult('access-review', 'manual'),
      mockResult('api-key-lifetime', 'pass'),
    ]

    const evaluated = evaluateRiskRegister(results)
    const takeover = evaluated.find(r => r.id === 'risk-account-takeover')
    const secretExp = evaluated.find(r => r.id === 'risk-secret-exposure')
    const orphaned = evaluated.find(r => r.id === 'risk-orphaned-access')
    const vendorRisk = evaluated.find(r => r.id === 'risk-third-party-vendor')

    expect(takeover?.mitigationStatus).toBe('mitigated')
    expect(takeover?.residualLevel).toBe('low')
    expect(secretExp?.mitigationStatus).toBe('exposed')
    expect(secretExp?.residualLevel).toBe('critical')
    expect(secretExp?.failingChecks).toEqual(['env-encrypted'])
    expect(orphaned?.mitigationStatus).toBe('partial')
    expect(orphaned?.residualLevel).toBe('medium')
    expect(vendorRisk?.mitigationStatus).toBe('policy-driven')
  })

  it('detects active third-party subprocessors from Stacks app drivers and orders active first', () => {
    const vendors = detectSubprocessorCatalog({
      databaseDriver: 'postgres',
      cacheDriver: 'redis',
      emailDriver: 'ses',
      paymentDriver: 'stripe',
      aiProvider: 'anthropic',
      searchDriver: 'meilisearch',
      storageDriver: 's3',
      cloudDriver: 'aws',
      queueDriver: 'sqs',
    })

    const activeIds = vendors.filter(v => v.active).map(v => v.id)
    expect(activeIds).toContain('vendor-aws')
    expect(activeIds).toContain('vendor-stripe')
    expect(activeIds).toContain('vendor-ai-provider')
    expect(activeIds).toContain('vendor-managed-db')
    expect(activeIds).toContain('vendor-search')
    expect(activeIds).toContain('vendor-redis')
    expect(vendors.find(v => v.id === 'vendor-ai-provider')?.name).toBe('Anthropic')
    expect(vendors.find(v => v.id === 'vendor-aws')?.detectedFrom).toContain('config/cloud.ts (aws)')

    const localOnly = detectSubprocessorCatalog({
      databaseDriver: 'sqlite',
      cacheDriver: 'memory',
      emailDriver: 'log',
      storageDriver: 'local',
    })
    expect(localOnly.filter(v => v.active).length).toBe(0)
  })
})

it('uses the same latest result for coverage and risk after a check is retried', () => {
  const results = [
    mockResult('mfa', 'fail', ['CC6.1']),
    mockResult('mfa', 'pass', ['CC6.1']),
  ]
  const coverage = buildCriteriaCoverage(results).find(row => row.code === 'CC6.1')!
  expect(coverage.status).toBe('covered')
  expect(coverage.checks).toHaveLength(1)
  const risk = evaluateRiskRegister(results).find(row => row.id === 'risk-account-takeover')!
  expect(risk.passingChecks).toContain('mfa')
  expect(risk.failingChecks).toEqual([])
})

it('treats blank settings as omitted and keeps policy metadata in its Markdown cells', () => {
  const policy = COMPLIANCE_POLICIES[0]!
  const md = renderPolicyTemplate(policy, { appName: '  ', companyName: '  ', effectiveDate: '  ' })
  expect(md).toContain('Stacks Application (Stacks Application)')
  expect(md).toMatch(/Effective Date:\*\* \d{4}-\d{2}-\d{2}/)
  const custom = renderPolicyTemplate(policy, { appName: 'Acme\nHealth', effectiveDate: 'Pending | review' })
  expect(custom).toContain('Acme Health (Acme Health)')
  expect(custom).toContain('| 1.0 | Pending \\| review |')
})

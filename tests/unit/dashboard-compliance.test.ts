import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import ComplianceEvidenceAction from '../../storage/framework/defaults/app/Actions/Dashboard/Security/ComplianceEvidenceAction'
import ComplianceIndexAction, { isComplianceStandard, listRecentEvidenceBundles } from '../../storage/framework/defaults/app/Actions/Dashboard/Security/ComplianceIndexAction'
import { buildWebSidebarSections } from '../../storage/framework/defaults/resources/functions/dashboard/sidebar'
import { resolveDashboardApiAccessGroup } from '../../storage/framework/defaults/routes/dashboard-api'

const ROOT = resolve(import.meta.dir, '../..')
const read = (rel: string): string => readFileSync(resolve(ROOT, rel), 'utf8')

function mockRequest(params: Record<string, unknown> = {}): any {
  return {
    get: (key: string, fallback?: unknown) => (key in params ? params[key] : fallback),
    user: async () => ({ id: 1, email: 'admin@example.com' }),
  }
}

describe('Dashboard Compliance Admin Panel & Audit Fixes', () => {
  it('validates compliance standards strictly', () => {
    expect(isComplianceStandard('soc2')).toBe(true)
    expect(isComplianceStandard('hipaa')).toBe(true)
    expect(isComplianceStandard('gdpr')).toBe(true)
    expect(isComplianceStandard('pci')).toBe(false)
    expect(isComplianceStandard('')).toBe(false)
  })

  it('evaluates SOC 2, HIPAA, and GDPR readiness and optional cloud checks in ComplianceIndexAction', async () => {
    const res = await ComplianceIndexAction.handle(mockRequest({ profile: 'gdpr' }))
    expect(res.status).toBe(200)
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')

    const body = await res.json() as any
    expect(body.report.version).toBe(1)
    expect(body.report.profile).toBe('gdpr')
    expect(Array.isArray(body.report.checks)).toBe(true)
    expect(body.report.checks.length).toBeGreaterThanOrEqual(20)
    expect(body.cloudEnabled).toBe(false)

    // Side-by-side framework cards for SOC 2, HIPAA, and GDPR
    expect(body.frameworks.map((fw: any) => fw.id)).toEqual(['soc2', 'hipaa', 'gdpr'])
    for (const fw of body.frameworks) {
      expect(typeof fw.readinessPercent).toBe('number')
      expect(typeof fw.automatedPassPercent).toBe('number')
      expect(fw.total).toBe(fw.summary.pass + fw.summary.fail + fw.summary.manual)
    }

    // Every check exposes soc2, hipaa, and gdpr criteria mappings
    for (const check of body.report.checks) {
      expect(Array.isArray(check.soc2)).toBe(true)
      expect(Array.isArray(check.hipaa)).toBe(true)
      expect(Array.isArray(check.gdpr)).toBe(true)
    }

    // All 8 auditor evidence items are returned with 3-framework criteria mappings
    expect(body.evidenceItems.length).toBe(8)
    expect(body.evidenceItems.map((e: any) => e.file)).toContain('processing-register.json')
    for (const item of body.evidenceItems) {
      expect(Array.isArray(item.supports.soc2)).toBe(true)
      expect(Array.isArray(item.supports.hipaa)).toBe(true)
      expect(Array.isArray(item.supports.gdpr)).toBe(true)
    }

    // Governance library: policies, framework criteria catalog, dynamic risk register, subprocessors, personnel tasks
    expect(body.library.policies.length).toBeGreaterThanOrEqual(10)
    expect(body.library.policies[0].markdown).toContain('# ')
    expect(typeof body.library.policies[0].checkSummary.total).toBe('number')
    expect(body.library.criteria.some((c: any) => c.standard === 'soc2' && c.code === 'CC6.1')).toBe(true)
    expect(body.library.criteria.some((c: any) => c.standard === 'hipaa' && c.code === '164.312(d)')).toBe(true)
    expect(body.library.criteria.some((c: any) => c.standard === 'gdpr' && c.code === 'Art. 30')).toBe(true)
    expect(body.library.risks.length).toBeGreaterThanOrEqual(9)
    expect(body.library.vendors.length).toBeGreaterThanOrEqual(7)
    expect(body.library.personnelTasks.length).toBeGreaterThanOrEqual(8)

    // Cloud flag appends synthesized AWS CloudFormation checks
    const cloudRes = await ComplianceIndexAction.handle(mockRequest({ profile: 'soc2', cloud: '1' }))
    expect(cloudRes.status).toBe(200)
    const cloudBody = await cloudRes.json() as any
    expect(cloudBody.cloudEnabled).toBe(true)
    expect(cloudBody.report.checks.some((c: any) => String(c.id).startsWith('cloud-'))).toBe(true)
  })

  it('rejects unknown profile parameters with 422 on both Compliance actions', async () => {
    const indexRes = await ComplianceIndexAction.handle(mockRequest({ profile: 'iso27001' }))
    expect(indexRes.status).toBe(422)

    const evidenceRes = await ComplianceEvidenceAction.handle(mockRequest({ profile: 'fedramp' }))
    expect(evidenceRes.status).toBe(422)
  })

  it('lists recent evidence bundles newest-first while skipping empty directories and symlinks', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'stacks-compliance-bundles-'))
    try {
      const evidenceRoot = join(scratch, 'storage/compliance/evidence')
      mkdirSync(evidenceRoot, { recursive: true })

      for (let i = 1; i <= 6; i++) {
        const dir = join(evidenceRoot, `2026-12-1${i}T00-00-00Z`)
        mkdirSync(dir)
        writeFileSync(join(dir, 'README.md'), '# bundle\n')
      }

      // Empty folder and symlink must both be ignored
      mkdirSync(join(evidenceRoot, '2026-12-19T00-00-00Z-empty'))
      const outside = mkdtempSync(join(tmpdir(), 'stacks-outside-'))
      writeFileSync(join(outside, 'README.md'), '# outside\n')
      symlinkSync(outside, join(evidenceRoot, '2026-12-20T00-00-00Z-link'))

      const listed = listRecentEvidenceBundles(scratch)
      expect(listed.length).toBe(5)
      expect(listed[0]?.name).toBe('2026-12-16T00-00-00Z')
      expect(listed[0]?.directory).toBe('storage/compliance/evidence/2026-12-16T00-00-00Z')
      expect(listed[0]?.fileCount).toBe(1)
      rmSync(outside, { recursive: true, force: true })
    }
    finally {
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  it('writes an owner-only 0700 auditor evidence bundle without echoing raw PII in the JSON response', async () => {
    let createdDir = ''
    try {
      const res = await ComplianceEvidenceAction.handle(mockRequest({ profile: 'gdpr' }))
      expect(res.status).toBe(200)
      expect(res.headers.get('Cache-Control')).toBe('private, no-store')

      const body = await res.json() as any
      expect(body.profile).toBe('gdpr')
      expect(typeof body.directory).toBe('string')
      expect(body.directory.startsWith('storage/compliance/evidence/')).toBe(true)

      createdDir = resolve(ROOT, body.directory)
      expect(existsSync(createdDir)).toBe(true)
      expect(statSync(createdDir).mode & 0o777).toBe(0o700)
      expect(body.writtenFiles).toContain('README.md')
      expect(body.writtenFiles).toContain('processing-register.json')
      expect(body.summary.total).toBe(8)

      // HTTP payload omits `data` so access-review emails remain strictly on the 0700 disk directory
      for (const file of body.files) {
        expect('data' in file).toBe(false)
      }
    }
    finally {
      if (createdDir && existsSync(createdDir))
        rmSync(createdDir, { recursive: true, force: true })
    }
  })

  it('wires /security/compliance into routes, sidebar, section landing, Spotlight, and STX templates', () => {
    expect(existsSync(resolve(ROOT, 'storage/framework/defaults/views/dashboard/security/compliance.stx'))).toBe(true)
    const component = read('storage/framework/defaults/resources/components/Dashboard/Security/ComplianceDashboard.stx')
    expect(component).toContain("dashboardApi<ComplianceIndexPayload>(")
    expect(component).toContain("'/api/dashboard/security/compliance/evidence'")
    expect(component).toContain("id: 'policies'")
    expect(component).toContain("id: 'criteria'")
    expect(component).toContain("id: 'governance'")
    expect(component).toContain('Download Full Policy Pack (.md)')
    expect(component).toContain('activePolicyMarkdown()')
    expect(component).not.toMatch(/(?<![.\w])fetch\s*\(/)
    expect(component).not.toMatch(/(?<![.\w])(?:document|window)\./)
    const templateOnly = component
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
    expect(templateOnly).not.toMatch(/\w+\(\)![,.)\s\]]/)
    expect(templateOnly).not.toContain('!.')

    const apiRoutes = read('storage/framework/defaults/routes/dashboard-api.ts')
    expect(apiRoutes).toContain("route.get('/security/compliance', 'Actions/Dashboard/Security/ComplianceIndexAction').cache({ private: true, noStore: true })")
    expect(apiRoutes).toContain("route.post('/security/compliance/evidence', 'Actions/Dashboard/Security/ComplianceEvidenceAction').rateLimit(6, 'minute')")
    expect(resolveDashboardApiAccessGroup('/api/dashboard/security/compliance')).toBeUndefined()
    expect(resolveDashboardApiAccessGroup('/api/dashboard/security/compliance/evidence')).toBeUndefined()

    const landing = read('storage/framework/defaults/resources/functions/dashboard/section-landing.ts')
    expect(landing).toContain("'/security/compliance'")

    const spotlight = read('storage/framework/defaults/resources/components/Dashboard/GlobalSearch.stx')
    expect(spotlight).toContain("'/security/compliance'")
    expect(spotlight).toContain("id: 'page-compliance'")
    expect(spotlight).toContain("id: 'action-compliance-check'")
  })

  it('includes Compliance under Management and deduplicates Marketing Campaigns in sidebar sections', () => {
    const sections = buildWebSidebarSections()
    const management = sections.find(section => section.id === 'management')
    expect(management).toBeDefined()
    const complianceItem = management?.items.find(item => item.href === '/security/compliance')
    expect(complianceItem).toBeDefined()
    expect(complianceItem?.label).toBe('Compliance')
    expect(complianceItem?.roles).toEqual(['admin'])

    const marketing = sections.find(section => section.id === 'marketing')
    if (marketing) {
      const campaignRows = marketing.items.filter(item => item.label === 'Campaigns')
      expect(campaignRows.length).toBe(1)
    }
  })

  it('supports pre-resolution legacy errors schemas and missing errors tables in commerce error queries', () => {
    const fetchSource = read('storage/framework/core/commerce/src/errors/fetch.ts')
    const updateSource = read('storage/framework/core/commerce/src/errors/update.ts')

    expect(fetchSource).toContain("tableExists('errors')")
    expect(fetchSource).toContain("tableHasColumn('errors', 'resolution')")
    expect(fetchSource).toContain("CASE WHEN status = 1 THEN 'resolved' WHEN status = 2 THEN 'ignored' ELSE 'unresolved' END")
    expect(updateSource).toContain("tableHasColumn('errors', 'resolution')")
  })
})

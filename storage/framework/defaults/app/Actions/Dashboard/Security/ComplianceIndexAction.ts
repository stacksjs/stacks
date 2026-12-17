import type { ComplianceStandard } from '@stacksjs/compliance'
import type { RequestInstance } from '@stacksjs/types'
import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { Action } from '@stacksjs/actions/runtime'
import { gatherComplianceInputs } from '@stacksjs/buddy/compliance-inputs'
import {
  buildCriteriaCoverage,
  COMPLIANCE_PERSONNEL_TASKS,
  COMPLIANCE_POLICIES,
  detectSubprocessorCatalog,
  evaluateRiskRegister,
  EVIDENCE_ITEMS,
  evidenceCriteria,
  renderPolicyTemplate,
  runComplianceChecks,
  STANDARD_NAMES,
} from '@stacksjs/compliance'
import { complianceProfile, config, overridesReady } from '@stacksjs/config'
import { projectPath } from '@stacksjs/path'
import { response } from '@stacksjs/router'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

const COMPLIANCE_STANDARDS: readonly ComplianceStandard[] = ['soc2', 'hipaa', 'gdpr']
const CLOUD_ENVIRONMENTS = ['development', 'staging', 'production'] as const
type CloudEnvironment = (typeof CLOUD_ENVIRONMENTS)[number]
const MAX_RECENT_BUNDLES = 5

export function isComplianceStandard(value: string): value is ComplianceStandard {
  return (COMPLIANCE_STANDARDS as readonly string[]).includes(value)
}

function resolveCloudEnvironment(value: string): CloudEnvironment {
  return (CLOUD_ENVIRONMENTS as readonly string[]).includes(value)
    ? (value as CloudEnvironment)
    : 'production'
}

export interface ComplianceBundleSummary {
  name: string
  directory: string
  fileCount: number
}

export function listRecentEvidenceBundles(root: string): ComplianceBundleSummary[] {
  const baseDir = join(root, 'storage/compliance/evidence')
  if (!existsSync(baseDir))
    return []

  try {
    const baseStat = lstatSync(baseDir)
    if (!baseStat.isDirectory() || baseStat.isSymbolicLink())
      return []

    const entries = readdirSync(baseDir)
      .filter(name => !name.startsWith('.'))
      .sort((a, b) => b.localeCompare(a))

    const bundles: ComplianceBundleSummary[] = []
    for (const name of entries) {
      if (bundles.length >= MAX_RECENT_BUNDLES)
        break
      const fullPath = join(baseDir, name)
      try {
        const stat = lstatSync(fullPath)
        if (!stat.isDirectory() || stat.isSymbolicLink())
          continue
        const files = readdirSync(fullPath).filter(file => !file.startsWith('.'))
        if (files.length === 0)
          continue
        bundles.push({
          name,
          directory: relative(root, fullPath).replaceAll('\\', '/'),
          fileCount: files.length,
        })
      }
      catch {
        // Ignore unreadable bundle directories
      }
    }
    return bundles
  }
  catch {
    return []
  }
}

/**
 * `GET /api/dashboard/security/compliance`
 *
 * Evaluates live `buddy compliance:check` posture across SOC 2, HIPAA, and GDPR
 * from a single `gatherComplianceInputs()` pass so the Admin Panel and CLI
 * report identical findings, control mappings, and remediation steps.
 */
export default new Action({
  name: 'ComplianceIndexAction',
  description: 'Evaluate SOC 2, HIPAA, and GDPR compliance posture for the Admin Panel',
  method: 'GET',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    try {
      const profileParam = String(request.get?.('profile') ?? '').trim().toLowerCase()
      if (profileParam && !isComplianceStandard(profileParam)) {
        return response.json({
          message: 'Invalid compliance profile. Choose soc2, hipaa, or gdpr.',
        }, 422)
      }

      const cloudParam = String(request.get?.('cloud') ?? '').trim().toLowerCase()
      const cloudEnabled = cloudParam === '1' || cloudParam === 'true'
      const rawEnvironment = String(request.get?.('environment') ?? '').trim().toLowerCase()
      const cloudEnvironment = resolveCloudEnvironment(rawEnvironment)

      await overridesReady
      const configured = complianceProfile()
      const activeProfile: ComplianceStandard = isComplianceStandard(profileParam)
        ? profileParam
        : (configured || 'soc2')

      const root = projectPath()
      const inputs = await gatherComplianceInputs(root, {
        cloud: cloudEnabled,
        environment: cloudEnvironment,
      })

      const reports = {
        soc2: runComplianceChecks(inputs, { profile: 'soc2', configured }),
        hipaa: runComplianceChecks(inputs, { profile: 'hipaa', configured }),
        gdpr: runComplianceChecks(inputs, { profile: 'gdpr', configured }),
      }

      const frameworks = COMPLIANCE_STANDARDS.map((standard) => {
        const standardReport = reports[standard]
        const total = standardReport.checks.length
        const automatedTotal = standardReport.summary.pass + standardReport.summary.fail
        return {
          id: standard,
          label: STANDARD_NAMES[standard],
          isConfigured: configured === standard,
          total,
          summary: standardReport.summary,
          readinessPercent: total > 0 ? Math.round((standardReport.summary.pass / total) * 100) : 0,
          automatedPassPercent: automatedTotal > 0 ? Math.round((standardReport.summary.pass / automatedTotal) * 100) : 100,
        }
      })

      const activeReport = reports[activeProfile]
      const checkById = new Map(activeReport.checks.map(c => [c.id, c]))
      const appName = String(config.get?.('app.name') ?? config.app?.name ?? 'Stacks Application')

      const policies = COMPLIANCE_POLICIES.map((policy) => {
        let passing = 0
        let failing = 0
        let manual = 0
        for (const id of policy.relatedChecks) {
          const found = checkById.get(id)
          if (!found) continue
          if (found.status === 'pass') passing++
          else if (found.status === 'fail') failing++
          else manual++
        }
        return {
          ...policy,
          markdown: renderPolicyTemplate(policy, { appName }),
          checkSummary: {
            total: passing + failing + manual,
            passing,
            failing,
            manual,
          },
        }
      })

      const criteria = buildCriteriaCoverage(activeReport.checks)
      const risks = evaluateRiskRegister(activeReport.checks)
      const vendors = detectSubprocessorCatalog({
        databaseDriver: String(config.get?.('database.default') ?? inputs.database.driver ?? ''),
        cacheDriver: String(config.get?.('cache.driver') ?? ''),
        emailDriver: String(config.get?.('email.default') ?? ''),
        paymentDriver: String(config.get?.('payment.driver') ?? ''),
        aiProvider: String(config.get?.('ai.default') ?? ''),
        searchDriver: String(config.get?.('searchEngine.driver') ?? ''),
        storageDriver: String(config.get?.('filesystems.driver') ?? ''),
        cloudDriver: String(config.get?.('cloud.driver') ?? ''),
        queueDriver: String(config.get?.('queue.default') ?? ''),
      })

      const evidenceItems = EVIDENCE_ITEMS.map(item => ({
        id: item.id,
        file: item.file,
        title: item.title,
        shows: item.shows,
        checks: item.checks === 'all' ? ('all' as const) : [...item.checks],
        supports: evidenceCriteria(item),
      }))

      return response.json({
        report: activeReport,
        configured,
        cloudEnabled,
        cloudEnvironment,
        frameworks,
        evidenceItems,
        recentBundles: listRecentEvidenceBundles(root),
        library: {
          policies,
          criteria,
          risks,
          vendors,
          personnelTasks: COMPLIANCE_PERSONNEL_TASKS,
        },
      }, {
        status: 200,
        headers: { 'Cache-Control': 'private, no-store' },
      })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Compliance posture could not be evaluated.', 'ComplianceIndexAction')
    }
  },
})

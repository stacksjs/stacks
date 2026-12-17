import type { ComplianceStandard } from '@stacksjs/compliance'
import type { RequestInstance } from '@stacksjs/types'
import { relative } from 'node:path'
import { Action } from '@stacksjs/actions/runtime'
import { collectEvidence, defaultEvidenceDirectory, writeEvidenceBundle } from '@stacksjs/buddy/compliance-evidence'
import { EVIDENCE_ITEMS } from '@stacksjs/compliance'
import { complianceProfile, overridesReady } from '@stacksjs/config'
import { projectPath } from '@stacksjs/path'
import { response } from '@stacksjs/router'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { isComplianceStandard, listRecentEvidenceBundles } from './ComplianceIndexAction'

let collectingEvidence = false

/**
 * `POST /api/dashboard/security/compliance/evidence`
 *
 * Collects and writes an owner-only (`0700` / `0600`) auditor evidence bundle
 * under `storage/compliance/evidence/<timestamp>/` using the same collectors
 * as `buddy compliance:evidence`. Returns collection metadata without echoing
 * raw personal data (`access-review.json`) over HTTP.
 */
export default new Action({
  name: 'ComplianceEvidenceAction',
  description: 'Generate an auditor compliance evidence bundle on disk',
  method: 'POST',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    if (collectingEvidence) {
      return response.json({
        message: 'An evidence bundle is already being collected. Please wait for it to finish.',
      }, 429)
    }

    const profileParam = String(request.get?.('profile') ?? '').trim().toLowerCase()
    if (profileParam && !isComplianceStandard(profileParam)) {
      return response.json({
        message: 'Invalid compliance profile. Choose soc2, hipaa, or gdpr.',
      }, 422)
    }

    collectingEvidence = true
    try {
      await overridesReady
      const configured = complianceProfile()
      const activeProfile: ComplianceStandard = isComplianceStandard(profileParam)
        ? profileParam
        : (configured || 'soc2')

      const root = projectPath()
      const now = new Date()
      const bundle = await collectEvidence(root, {
        profile: activeProfile,
        configured,
        now,
      })

      const directory = defaultEvidenceDirectory(root, now)
      const writtenFiles = await writeEvidenceBundle(directory, bundle)

      const files = bundle.files.map((entry) => {
        const meta = EVIDENCE_ITEMS.find(item => item.id === entry.evidence.id)
        return {
          id: entry.evidence.id,
          file: meta?.file ?? `${entry.evidence.id}.json`,
          title: entry.evidence.title,
          status: entry.status,
          ...(entry.reason ? { reason: entry.reason } : {}),
          supports: entry.evidence.supports,
        }
      })

      const collectedCount = files.filter(file => file.status === 'collected').length
      const unavailableCount = files.length - collectedCount

      return response.json({
        directory: relative(root, directory).replaceAll('\\', '/'),
        collectedAt: bundle.context.collectedAt,
        profile: activeProfile,
        configured,
        writtenFiles,
        summary: {
          collected: collectedCount,
          unavailable: unavailableCount,
          total: files.length,
        },
        files,
        recentBundles: listRecentEvidenceBundles(root),
      }, {
        status: 200,
        headers: { 'Cache-Control': 'private, no-store' },
      })
    }
    catch (error) {
      return dashboardOperationalError(error, 'Compliance evidence bundle could not be generated.', 'ComplianceEvidenceAction')
    }
    finally {
      collectingEvidence = false
    }
  },
})

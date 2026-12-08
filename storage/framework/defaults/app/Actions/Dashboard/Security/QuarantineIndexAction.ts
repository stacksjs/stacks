import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { listQuarantine, malwareConfig } from '@stacksjs/malware'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'

/**
 * `GET /api/dashboard/security/quarantine`
 *
 * Lists quarantined files with optional `surface`, `verdict`, and `search`
 * filters. Guarded by dashboard admin middleware outside local development.
 * See Guardian P8.08 (stacksjs/stacks#3330).
 */
export default new Action({
  name: 'QuarantineIndexAction',
  description: 'List quarantined files for security review',
  method: 'GET',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    try {
      const surface = String(request.get?.('surface') ?? '').trim().toLowerCase()
      const verdict = String(request.get?.('verdict') ?? '').trim().toLowerCase()
      const search = String(request.get?.('search') ?? '').trim().toLowerCase().slice(0, 200)

      const records = await listQuarantine()
      const filtered = records.filter((record) => {
        if (surface && surface !== 'all' && (record.surface ?? '').toLowerCase() !== surface)
          return false
        if (verdict && verdict !== 'all' && record.verdict.toLowerCase() !== verdict)
          return false
        if (search) {
          const haystack = [
            record.id,
            record.originalName,
            record.originalPath,
            record.originalDisk,
            record.sha256,
            record.signature,
            record.surface,
            record.uploader,
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase()
          if (!haystack.includes(search))
            return false
        }
        return true
      })

      const limitRaw = Number(request.get?.('limit') ?? 200)
      const offsetRaw = Number(request.get?.('offset') ?? 0)
      const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 500) : 200
      const offset = Number.isInteger(offsetRaw) && offsetRaw >= 0 ? Math.min(offsetRaw, 100_000) : 0
      const pageItems = filtered.slice(offset, offset + limit)

      const config = malwareConfig()
      return {
        items: pageItems.map(r => ({
          id: r.id,
          originalDisk: r.originalDisk ?? 'local',
          originalPath: r.originalPath ?? null,
          originalName: r.originalName ?? null,
          storageKey: r.storageKey ?? null,
          size: r.bytes,
          sha256: r.sha256,
          signature: r.signature ?? null,
          verdict: r.verdict,
          driver: r.driver,
          surface: r.surface ?? null,
          uploader: r.uploader ?? null,
          quarantinedAt: r.quarantinedAt,
        })),
        total: filtered.length,
        retentionDays: config.quarantine.retentionDays,
        disk: config.quarantine.disk,
      }
    }
    catch (error) {
      return dashboardOperationalError(error, 'Quarantined files could not be loaded.', 'QuarantineIndexAction')
    }
  },
})

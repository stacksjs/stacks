import { describe, expect, test } from 'bun:test'
import { validateBatchIds } from '../src/batch'
import { sanitizeCsvCell, toSafeCsv } from '../src/csv-safe'
import { buildGdprDataExport } from '../src/gdpr-export'
import { buildOpenMetricsText } from '../src/openmetrics'
import { detectScheduleConflicts } from '../src/schedule-conflicts'

describe('Wave 4 security & operational primitives', () => {
  test('neutralizes CSV formula injection (DDE) and quotes RFC 4180 delimiters', () => {
    expect(sanitizeCsvCell('=CMD("calc")')).toBe('"\'=CMD(""calc"")"')
    expect(sanitizeCsvCell('+1+1')).toBe("'+1+1")
    // Numbers stay numbers; a negative one is not a formula.
    expect(toSafeCsv(['sku', 'delta'], [['A', -12.5], ['B', 3]])).toBe('sku,delta\nA,-12.5\nB,3')
    expect(sanitizeCsvCell('-12.5')).toBe("'-12.5")
    expect(sanitizeCsvCell('@SUM(A1:A2)')).toBe("'@SUM(A1:A2)")
    const csv = toSafeCsv(['farm', 'note'], [['Gut "Nord", West', '=HYPERLINK("http://evil")']])
    expect(csv).toContain('"Gut ""Nord"", West"')
    expect(csv).toContain("'=HYPERLINK(")
  })

  test('redacts credentials and produces SHA-256 digest in GDPR Art. 15/20 export', () => {
    const pkg = buildGdprDataExport(42, {
      profile: { id: 42, email: 'farmer@example.de', password_hash: 'secret', totp_secret: 'abc' },
      tokens: [{ api_key: 'live_123', label: 'Desktop' }],
    }, { now: new Date('2026-12-17T12:00:00.000Z') })
    expect(pkg.exportSha256).toHaveLength(64)
    const serialized = JSON.stringify(pkg)
    expect(serialized).not.toContain('password_hash')
    expect(serialized).not.toContain('totp_secret')
    expect(serialized).not.toContain('api_key')
    expect(serialized).toContain('farmer@example.de')
  })

  test('validates bounded batch IDs, detects resource schedule conflicts, and formats OpenMetrics', () => {
    const batch = validateBatchIds([1, '2', 2, -5, 'bad', 3], { maxBatchSize: 10 })
    expect(batch.valid).toBe(true)
    expect(batch.ids).toEqual([1, 2, 3])
    expect(batch.rejectedCount).toBe(2)
    expect(validateBatchIds([1, 2, 3], { maxBatchSize: 2 }).valid).toBe(false)

    const conflicts = detectScheduleConflicts([
      { id: 'f1', resourceId: 'drone-1', startsAt: '2026-12-17T06:00:00Z', endsAt: '2026-12-17T07:00:00Z' },
      { id: 'f2', resourceId: 'drone-1', startsAt: '2026-12-17T06:30:00Z', endsAt: '2026-12-17T07:30:00Z' },
      { id: 'f3', resourceId: 'drone-1', startsAt: '2026-12-17T08:00:00Z', endsAt: '2026-12-17T09:00:00Z' },
    ])
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0]?.firstId).toBe('f1')
    expect(conflicts[0]?.secondId).toBe('f2')

    const metrics = buildOpenMetricsText([
      { name: 'openfarming_uptime_seconds', help: 'Process uptime', type: 'gauge', value: 120 },
      { name: 'openfarming_job_ok', help: 'Job status', type: 'gauge', value: 1, labels: { job: 'Purge"Test' } },
    ])
    expect(metrics).toContain('# TYPE openfarming_uptime_seconds gauge')
    expect(metrics).toContain('openfarming_job_ok{job="Purge\\"Test"} 1')
  })
})

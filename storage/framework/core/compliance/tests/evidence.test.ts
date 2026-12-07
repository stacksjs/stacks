/**
 * The evidence bundle's files and the criteria each supports
 * (stacksjs/stacks#3626). Gathering is `buddy compliance:evidence`'s job and
 * is tested there; this pins the mapping and the README.
 */
import type { EvidenceContext } from '../src'
import { describe, expect, it } from 'bun:test'
import { COMPLIANCE_CHECKS, EVIDENCE_ITEMS, evidenceCriteria, evidenceFile, evidenceReadme } from '../src'

const context: EvidenceContext = {
  collectedAt: '2030-01-04T02:30:00.000Z',
  app: { name: 'Fixture', url: 'https://app.example.com', env: 'production' },
  profile: 'hipaa',
}

const item = (id: string) => EVIDENCE_ITEMS.find(candidate => candidate.id === id)!

describe('the evidence bundle', () => {
  it('holds one file for each piece of evidence the issue lists', () => {
    expect(EVIDENCE_ITEMS.map(candidate => candidate.file)).toEqual([
      'compliance-check.json',
      'authentication.json',
      'transport.json',
      'access-review.json',
      'backups.json',
      'audit-log.json',
      'retention.json',
    ])
  })

  it('takes each file\'s criteria from the checks it is evidence for', () => {
    for (const candidate of EVIDENCE_ITEMS) {
      const supports = evidenceCriteria(candidate)
      expect(supports.soc2.length).toBeGreaterThan(0)
      expect(supports.hipaa.length).toBeGreaterThan(0)
    }
    expect(evidenceCriteria(item('authentication'))).toEqual({ soc2: ['CC6.1'], hipaa: ['164.312(a)(2)(iii)', '164.312(d)', '164.308(a)(5)(ii)(D)'] })
    expect(evidenceCriteria(item('transport'))).toEqual({ soc2: ['CC6.6', 'CC6.7'], hipaa: ['164.312(c)(1)', '164.312(e)(1)', '164.312(e)(2)(ii)'] })
    expect(evidenceCriteria(item('retention'))).toEqual({ soc2: ['CC7.2'], hipaa: ['164.312(b)', '164.316(b)(2)(i)'] })
    // The report is evidence for every check.
    const all = evidenceCriteria(item('compliance-check'))
    for (const check of COMPLIANCE_CHECKS) {
      expect(all.soc2).toEqual(expect.arrayContaining([...check.soc2]))
      expect(all.hipaa).toEqual(expect.arrayContaining([...check.hipaa]))
    }
  })

  it('refuses a file that names a check that does not exist', () => {
    expect(() => evidenceCriteria({ ...item('backups'), checks: ['backups', 'backup-everything'] })).toThrow('backup-everything')
  })

  it('heads each file with what it supports, and says why one was not collected', () => {
    const collected = evidenceFile(item('retention'), context, { data: { logs: { days: 2192 } } })
    expect(collected).toEqual({
      evidence: {
        id: 'retention',
        title: 'How long logs and records are kept',
        supports: { soc2: ['CC7.2'], hipaa: ['164.312(b)', '164.316(b)(2)(i)'] },
        collectedAt: context.collectedAt,
        collectedBy: 'buddy compliance:evidence',
        app: context.app,
      },
      status: 'collected',
      data: { logs: { days: 2192 } },
    })
    const missing = evidenceFile(item('transport'), context, { reason: 'https://app.example.com did not answer within 10 seconds.' })
    expect([missing.status, missing.reason, missing.data]).toEqual(['unavailable', 'https://app.example.com did not answer within 10 seconds.', null])
  })

  it('names the command that collected it, in every file and the README', () => {
    const synced = { ...context, collectedBy: 'buddy compliance:sync secureframe' as const }
    expect(evidenceFile(item('retention'), synced, { data: {} }).evidence.collectedBy).toBe('buddy compliance:sync secureframe')
    expect(evidenceReadme(synced, [])).toContain('Collected by `buddy compliance:sync secureframe` from Fixture')
    expect(evidenceReadme(context, [])).toContain('Collected by `buddy compliance:evidence` from Fixture')
  })

  it('writes a README that lists every file, its criteria and what was not collected', () => {
    const files = EVIDENCE_ITEMS.map(candidate => candidate.id === 'transport'
      ? evidenceFile(candidate, context, { reason: 'APP_URL | is not set.' })
      : evidenceFile(candidate, context, { data: {} }))
    const readme = evidenceReadme(context, files)
    expect(readme).toContain('# Compliance evidence, 2030-01-04T02:30:00.000Z')
    expect(readme).toContain('from Fixture (https://app.example.com, APP_ENV=production), against HIPAA.')
    for (const candidate of EVIDENCE_ITEMS) expect(readme).toContain(`| \`${candidate.file}\``)
    expect(readme).toContain('| `retention.json` | The days log files, audit rows, the activity feed and the request log are kept, and where each value comes from. | CC7.2 | 164.312(b), 164.316(b)(2)(i) |')
    expect(readme).toContain('| `transport.json` (not collected) |')
    // A `|` in a reason would end the table cell, or here, nothing; it is escaped either way.
    expect(readme).toContain('## Not collected\n\n- `transport.json`: APP_URL \\| is not set.')
    expect(readme).toContain('lists every account\'s email address')
    expect(evidenceReadme(context, files.filter(file => file.status === 'collected'))).not.toContain('Not collected')
  })
})

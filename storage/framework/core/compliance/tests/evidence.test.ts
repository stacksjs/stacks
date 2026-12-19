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
      'processing-register.json',
    ])
  })

  it('takes each file\'s criteria from the checks it is evidence for', () => {
    for (const candidate of EVIDENCE_ITEMS) {
      const supports = evidenceCriteria(candidate)
      expect(supports.soc2.length).toBeGreaterThan(0)
      if (candidate.id !== 'processing-register')
        expect(supports.hipaa.length).toBeGreaterThan(0)
      expect(supports.gdpr.length).toBeGreaterThan(0)
    }
    expect(evidenceCriteria(item('authentication'))).toEqual({
      soc2: ['CC6.1', 'CC6.2'],
      hipaa: ['164.312(a)(2)(iii)', '164.312(d)', '164.308(a)(5)(ii)(D)', '164.312(a)(1)'],
      gdpr: ['Art. 32(1)(b)', 'Art. 25(2)'],
    })
    expect(evidenceCriteria(item('transport'))).toEqual({
      soc2: ['CC6.6', 'CC6.7'],
      hipaa: ['164.312(c)(1)', '164.312(e)(1)', '164.312(e)(2)(ii)'],
      gdpr: ['Art. 25(1)', 'Art. 32(1)(b)', 'Art. 32(1)(a)'],
    })
    expect(evidenceCriteria(item('retention'))).toEqual({
      soc2: ['CC7.2'],
      hipaa: ['164.312(b)', '164.316(b)(2)(i)'],
      gdpr: ['Art. 5(1)(e)', 'Art. 5(2)'],
    })
    expect(evidenceCriteria(item('processing-register'))).toEqual({
      soc2: ['P4.2', 'P5.1', 'P1.1'],
      hipaa: [],
      gdpr: ['Art. 5(1)(e)', 'Art. 6(1)', 'Art. 15', 'Art. 17', 'Art. 20', 'Art. 30'],
    })
    // The report is evidence for every check.
    const all = evidenceCriteria(item('compliance-check'))
    for (const check of COMPLIANCE_CHECKS) {
      expect(all.soc2).toEqual(expect.arrayContaining([...check.soc2]))
      expect(all.hipaa).toEqual(expect.arrayContaining([...check.hipaa]))
      expect(all.gdpr).toEqual(expect.arrayContaining([...check.gdpr]))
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
        supports: { soc2: ['CC7.2'], hipaa: ['164.312(b)', '164.316(b)(2)(i)'], gdpr: ['Art. 5(1)(e)', 'Art. 5(2)'] },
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

  it('writes a README that lists every file, its criteria and what was not collected', () => {
    const files = EVIDENCE_ITEMS.map(candidate => candidate.id === 'transport'
      ? evidenceFile(candidate, context, { reason: 'APP_URL | is not set.' })
      : evidenceFile(candidate, context, { data: {} }))
    const readme = evidenceReadme(context, files)
    expect(readme).toContain('# Compliance evidence, 2030-01-04T02:30:00.000Z')
    expect(readme).toContain('from Fixture (https://app.example.com, APP_ENV=production), against HIPAA.')
    for (const candidate of EVIDENCE_ITEMS) expect(readme).toContain(`| \`${candidate.file}\``)
    expect(readme).toContain('| `retention.json` | The days log files, audit rows, the activity feed and the request log are kept, and where each value comes from. | CC7.2 | 164.312(b), 164.316(b)(2)(i) | Art. 5(1)(e), Art. 5(2) |')
    expect(readme).toContain('| `processing-register.json` |')
    expect(readme).toContain('| `transport.json` (not collected) |')
    // A `|` in a reason would end the table cell, or here, nothing; it is escaped either way.
    expect(readme).toContain('## Not collected\n\n- `transport.json`: APP_URL \\| is not set.')
    expect(readme).toContain('lists every account\'s email address')
    expect(evidenceReadme(context, files.filter(file => file.status === 'collected'))).not.toContain('Not collected')
  })
})

it('preserves each run when a collector reuses its context and result objects', () => {
  const app = { ...context.app }
  const data = { logs: { days: 400 } }
  const first = evidenceFile(item('retention'), { ...context, app }, { data })
  app.env = 'local'
  data.logs.days = 5
  const second = evidenceFile(item('retention'), { ...context, app }, { data })
  expect(first.evidence.app.env).toBe('production')
  expect(first.data?.logs.days).toBe(400)
  expect(second.evidence.app.env).toBe('local')
  expect(second.data?.logs.days).toBe(5)
})

it('records a failed collection when one result cannot be written as JSON', () => {
  const circular: Record<string, unknown> = {}
  circular.self = circular
  const valid = evidenceFile(item('retention'), context, { data: { days: 0 } })
  for (const data of [undefined, circular, { count: 1n }, () => 'fixture']) {
    const file = evidenceFile(item('transport'), context, { data })
    expect(file).toMatchObject({ status: 'unavailable', data: null })
    expect(file.reason).toContain('JSON')
    expect(JSON.parse(JSON.stringify([valid, file]))).toEqual([valid, file])
    expect(evidenceReadme(context, [valid, file])).toContain('| `transport.json` (not collected)')
  }
})

it('distinguishes absent files from unavailable collectors in a partial bundle', () => {
  const files = [
    evidenceFile(item('transport'), context, { reason: '  ' }),
    evidenceFile(item('retention'), context, { data: { days: 0 } }),
  ]
  const readme = evidenceReadme(context, files)
  expect(readme).toContain('1 collected, 1 unavailable, 6 omitted')
  expect(readme).toContain('- `transport.json`: No reason given.')
  expect(readme).toContain('## Omitted files\n\n- `compliance-check.json`')
  expect(readme).not.toContain('lists every account')
  expect(evidenceReadme(context, [])).toContain('0 collected, 0 unavailable, 8 omitted')
})

it('lists the last attempt for each path once in the documented file order', () => {
  const files = [
    evidenceFile(item('retention'), context, { data: {} }),
    evidenceFile(item('transport'), context, { reason: 'Previous attempt failed' }),
    evidenceFile(item('transport'), context, { data: {} }),
  ]
  const readme = evidenceReadme(context, files)
  expect(readme).toContain('2 collected, 0 unavailable, 6 omitted')
  expect(readme).not.toContain('Previous attempt failed')
  expect(readme.indexOf('transport.json')).toBeLessThan(readme.indexOf('retention.json'))
  expect(readme.split('transport.json')).toHaveLength(2)
})

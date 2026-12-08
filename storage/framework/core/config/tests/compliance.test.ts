// The opt-in compliance profile (stacksjs/stacks#3599). One switch in
// config/compliance.ts says "this app is held to SOC 2" or "this app handles
// PHI"; every package reads its defaults through complianceDefault(), so an
// explicit setting always wins, an unset one takes the profile's value, and
// with no profile nothing changes.

import { afterEach, describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { COMPLIANCE_PROFILES, complianceDefault, complianceProfile } from '../src/compliance'
import { config } from '../src/config'
import { defaults } from '../src/defaults'
import { validateConfig } from '../src/validators'

const saved = config.compliance.profile
afterEach(() => { config.compliance.profile = saved })

describe('complianceDefault', () => {
  test('an explicit setting wins over the profile, even a falsy one', () => {
    expect(complianceDefault('auditRetentionDays', 30, 0, 'hipaa')).toBe(30)
    expect(complianceDefault('auditRetentionDays', 0, 90, 'hipaa')).toBe(0)
  })

  test('a setting left unset takes the profile\'s value', () => {
    expect(complianceDefault('auditRetentionDays', undefined, 0, 'soc2')).toBe(COMPLIANCE_PROFILES.soc2.auditRetentionDays)
    expect(complianceDefault('auditRetentionDays', undefined, 0, 'hipaa')).toBe(COMPLIANCE_PROFILES.hipaa.auditRetentionDays)
  })

  test('without a profile it is today\'s default', () => {
    expect(complianceDefault('auditRetentionDays', undefined, 0, false)).toBe(0)
  })

  test('reads the profile from config.compliance when none is passed', () => {
    config.compliance.profile = 'soc2'
    expect(complianceProfile()).toBe('soc2')
    expect(complianceDefault('auditRetentionDays', undefined, 0)).toBe(COMPLIANCE_PROFILES.soc2.auditRetentionDays)
    config.compliance.profile = false
    expect(complianceDefault('auditRetentionDays', undefined, 0)).toBe(0)
  })
})

describe('the profiles', () => {
  test('hipaa sets everything soc2 sets', () => {
    for (const key of Object.keys(COMPLIANCE_PROFILES.soc2))
      expect(COMPLIANCE_PROFILES.hipaa).toHaveProperty(key)
  })

  test('soc2 keeps audit records for a year and hipaa for six', () => {
    const DAY = 86_400_000
    const years = (days: number) => new Date(Date.UTC(2028, 0, 1) + days * DAY).getUTCFullYear() - 2028
    expect(years(COMPLIANCE_PROFILES.soc2.auditRetentionDays)).toBeGreaterThanOrEqual(1)
    expect(years(COMPLIANCE_PROFILES.hipaa.auditRetentionDays)).toBeGreaterThanOrEqual(6)
  })

  test('both encrypt, schedule, copy offsite and restore-test backups (stacksjs/stacks#3617)', () => {
    for (const profile of ['soc2', 'hipaa'] as const) {
      expect(COMPLIANCE_PROFILES[profile]).toMatchObject({ encryptedBackups: true, offsiteBackups: true, scheduledBackups: true, restoreTests: true })
      // An app that turned one off keeps it off.
      expect(complianceDefault('scheduledBackups', false, false, profile)).toBe(false)
    }
    expect(complianceDefault('encryptedBackups', undefined, false, false)).toBe(false)
  })

  test('both make a value that does not decrypt fail the read (stacksjs/stacks#3615)', () => {
    for (const profile of ['soc2', 'hipaa'] as const) {
      expect(COMPLIANCE_PROFILES[profile].throwOnDecryptFailure).toBe(true)
      expect(complianceDefault('throwOnDecryptFailure', false, false, profile)).toBe(false)
    }
    expect(complianceDefault('throwOnDecryptFailure', undefined, false, false)).toBe(false)
  })

  test('both log off a session after 15 idle minutes or 12 hours, and turn remember-me off (stacksjs/stacks#3602)', () => {
    for (const profile of ['soc2', 'hipaa'] as const) {
      expect(COMPLIANCE_PROFILES[profile]).toMatchObject({ idleTimeout: 15 * 60_000, sessionLifetime: 12 * 60 * 60_000, rememberMe: false })
      // An app that set its own keeps it, a zero included.
      expect(complianceDefault('idleTimeout', 0, 0, profile)).toBe(0)
      expect(complianceDefault('sessionLifetime', 8 * 60 * 60_000, 0, profile)).toBe(8 * 60 * 60_000)
      expect(complianceDefault('rememberMe', true, true, profile)).toBe(true)
    }
    // Without a profile, no idle limit, no session limit and remember-me on, as before.
    expect(complianceDefault('idleTimeout', undefined, 0, false)).toBe(0)
    expect(complianceDefault('sessionLifetime', undefined, 0, false)).toBe(0)
    expect(complianceDefault('rememberMe', undefined, true, false)).toBe(true)
  })
})

describe('choosing a profile', () => {
  test('a misspelled profile throws rather than meaning no profile', () => {
    config.compliance.profile = 'HIPAA' as never
    expect(() => complianceProfile()).toThrow('soc2')
    expect(() => complianceDefault('auditRetentionDays', undefined, 0)).toThrow()
  })

  test('validateConfig reports a profile it does not know', () => {
    const issues = validateConfig({ compliance: { profile: 'soc-2' } } as never)
    expect(issues.map(issue => issue.path)).toEqual(['compliance.profile'])
    expect(validateConfig({ compliance: { profile: false } } as never)).toEqual([])
    expect(validateConfig({ compliance: { profile: 'hipaa' } } as never)).toEqual([])
  })

  test('no profile is the default, in the framework and in the app config a new project gets', async () => {
    expect(defaults.compliance.profile).toBe(false)
    const app = (await import(resolve(import.meta.dir, '../../../../../config/compliance.ts'))).default
    expect(app.profile).toBe(false)
  })
})

// The opt-in compliance profile (stacksjs/stacks#3599). One switch in
// config/compliance.ts says "this app is held to SOC 2" or "this app handles
// PHI"; every package reads its defaults through complianceDefault(), so an
// explicit setting always wins, an unset one takes the profile's value, and
// with no profile nothing changes.

import { afterEach, describe, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { COMPLIANCE_PROFILES, complianceDefault, complianceProfile, deployedComplianceProfile, isDeployedEnvironment, isLocalHost, securityHeadersDisabled } from '../src/compliance'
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
  test('hipaa and gdpr set everything soc2 sets', () => {
    for (const key of Object.keys(COMPLIANCE_PROFILES.soc2)) {
      expect(COMPLIANCE_PROFILES.hipaa).toHaveProperty(key)
      expect(COMPLIANCE_PROFILES.gdpr).toHaveProperty(key)
    }
    expect(COMPLIANCE_PROFILES.gdpr.auditRetentionDays).toBe(COMPLIANCE_PROFILES.soc2.auditRetentionDays)
    expect(COMPLIANCE_PROFILES.gdpr.multiAzDatabases).toBe(false)
    expect(COMPLIANCE_PROFILES.gdpr.mfaRequired).toBe(true)
    expect(COMPLIANCE_PROFILES.gdpr.encryptedBackups).toBe(true)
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

  test('both send pages a report-only CSP and API responses a strict one, unless the app set its own (stacksjs/stacks#3616)', () => {
    for (const profile of ['soc2', 'hipaa'] as const) {
      expect(COMPLIANCE_PROFILES[profile]).toMatchObject({ pageCsp: 'report-only', apiCsp: "default-src 'none'; frame-ancestors 'none'" })
      // An app that turned the page policy off, or wrote its own, keeps it.
      expect(complianceDefault('pageCsp', false, false, profile)).toBe(false)
      expect(complianceDefault('apiCsp', "default-src 'self'", false, profile)).toBe("default-src 'self'")
    }
    // Without a profile, neither is sent, as before.
    expect(complianceDefault('pageCsp', undefined, false, false)).toBe(false)
    expect(complianceDefault('apiCsp', undefined, false, false)).toBe(false)
  })

  test('both record security events, and an app that turned them off keeps them off (stacksjs/stacks#3608)', () => {
    for (const profile of ['soc2', 'hipaa'] as const) {
      expect(COMPLIANCE_PROFILES[profile].securityEvents).toBe(true)
      expect(complianceDefault('securityEvents', false, false, profile)).toBe(false)
    }
    // Without a profile nothing is recorded, as before, unless the app asks.
    expect(complianceDefault('securityEvents', undefined, false, false)).toBe(false)
    expect(complianceDefault('securityEvents', true, false, false)).toBe(true)
  })

  test('both require a second factor of everyone, and an app that set its own keeps it (stacksjs/stacks#3601)', () => {
    for (const profile of ['soc2', 'hipaa'] as const) {
      expect(COMPLIANCE_PROFILES[profile].mfaRequired).toBe(true)
      expect(complianceDefault('mfaRequired', false, false, profile)).toBe(false)
      expect(complianceDefault('mfaRequired', { roles: ['admin'] }, false, profile)).toEqual({ roles: ['admin'] })
    }
    // Without a profile nobody has to, as before, unless the app asks.
    expect(complianceDefault('mfaRequired', undefined, false, false)).toBe(false)
    expect(complianceDefault('mfaRequired', true, false, false)).toBe(true)
  })

  test('both ask a new password for 12 characters, a breach check and the last 5, and an app that set its own keeps it (stacksjs/stacks#3604)', () => {
    for (const profile of ['soc2', 'hipaa'] as const) {
      expect(COMPLIANCE_PROFILES[profile].passwordMinLength).toBe(12)
      expect(COMPLIANCE_PROFILES[profile].breachedPasswords).toBe(true)
      expect(COMPLIANCE_PROFILES[profile].passwordHistory).toBe(5)
      expect(complianceDefault('passwordMinLength', 8, 8, profile)).toBe(8)
      expect(complianceDefault('breachedPasswords', false, false, profile)).toBe(false)
      expect(complianceDefault('passwordHistory', 0, 0, profile)).toBe(0)
    }
    // Without a profile: 8 characters, no breach check, no history, as before.
    expect(complianceDefault('passwordMinLength', undefined, 8, false)).toBe(8)
    expect(complianceDefault('breachedPasswords', undefined, false, false)).toBe(false)
    expect(complianceDefault('passwordHistory', undefined, 0, false)).toBe(0)
  })

  test('both let an API key live 90 days at most, and an app that set its own keeps it (stacksjs/stacks#3607)', () => {
    for (const profile of ['soc2', 'hipaa'] as const) {
      expect(COMPLIANCE_PROFILES[profile].apiKeyMaxLifetime).toBe(90 * 24 * 60 * 60_000)
      expect(complianceDefault('apiKeyMaxLifetime', 30 * 24 * 60 * 60_000, 0, profile)).toBe(30 * 24 * 60 * 60_000)
      expect(complianceDefault('apiKeyMaxLifetime', 0, 0, profile)).toBe(0)
    }
    // Without a profile a key lives until it is revoked, as before, unless the app asks.
    expect(complianceDefault('apiKeyMaxLifetime', undefined, 0, false)).toBe(0)
  })

  test('only hipaa runs its databases Multi-AZ, and a database that says otherwise keeps its answer (stacksjs/stacks#3623)', () => {
    expect(complianceDefault('multiAzDatabases', undefined, false, 'hipaa')).toBe(true)
    expect(complianceDefault('multiAzDatabases', undefined, false, 'soc2')).toBe(false)
    expect(complianceDefault('multiAzDatabases', undefined, false, false)).toBe(false)
    expect(complianceDefault('multiAzDatabases', false, false, 'hipaa')).toBe(false)
  })

  test('both turn CloudTrail on with 365-day (soc2) or 2192-day (hipaa) CloudWatch Logs retention, and an app that set its own keeps it (stacksjs/stacks#3619)', () => {
    expect(COMPLIANCE_PROFILES.soc2.cloudTrail).toBe(true)
    expect(COMPLIANCE_PROFILES.hipaa.cloudTrail).toBe(true)
    expect(COMPLIANCE_PROFILES.soc2.cloudTrailLogRetentionDays).toBe(365)
    expect(COMPLIANCE_PROFILES.hipaa.cloudTrailLogRetentionDays).toBe(2192)

    for (const profile of ['soc2', 'hipaa'] as const) {
      expect(complianceDefault('cloudTrail', undefined, false, profile)).toBe(true)
      expect(complianceDefault('cloudTrail', false, false, profile)).toBe(false)
      expect(complianceDefault('cloudTrailLogRetentionDays', 90, 365, profile)).toBe(90)
    }
    expect(complianceDefault('cloudTrail', undefined, false, false)).toBe(false)
    expect(complianceDefault('cloudTrailLogRetentionDays', undefined, 365, false)).toBe(365)
  })

  test('both turn GuardDuty and AWS Config on, and an app that turned either off keeps it off (stacksjs/stacks#3620)', () => {
    expect(COMPLIANCE_PROFILES.soc2.guardDuty).toBe(true)
    expect(COMPLIANCE_PROFILES.hipaa.guardDuty).toBe(true)
    expect(COMPLIANCE_PROFILES.soc2.awsConfig).toBe(true)
    expect(COMPLIANCE_PROFILES.hipaa.awsConfig).toBe(true)

    for (const profile of ['soc2', 'hipaa'] as const) {
      expect(complianceDefault('guardDuty', undefined, false, profile)).toBe(true)
      expect(complianceDefault('guardDuty', false, false, profile)).toBe(false)
      expect(complianceDefault('awsConfig', undefined, false, profile)).toBe(true)
      expect(complianceDefault('awsConfig', false, false, profile)).toBe(false)
    }
    expect(complianceDefault('guardDuty', undefined, false, false)).toBe(false)
    expect(complianceDefault('awsConfig', undefined, false, false)).toBe(false)
  })

  test('both turn VPC flow logs and private app subnets on, with profile log retention (stacksjs/stacks#3621)', () => {
    expect(COMPLIANCE_PROFILES.soc2.vpcFlowLogs).toBe(true)
    expect(COMPLIANCE_PROFILES.hipaa.vpcFlowLogs).toBe(true)
    expect(COMPLIANCE_PROFILES.soc2.vpcFlowLogRetentionDays).toBe(365)
    expect(COMPLIANCE_PROFILES.hipaa.vpcFlowLogRetentionDays).toBe(2192)
    expect(COMPLIANCE_PROFILES.soc2.privateAppSubnets).toBe(true)
    expect(COMPLIANCE_PROFILES.hipaa.privateAppSubnets).toBe(true)

    for (const profile of ['soc2', 'hipaa'] as const) {
      expect(complianceDefault('vpcFlowLogs', undefined, false, profile)).toBe(true)
      expect(complianceDefault('vpcFlowLogs', false, false, profile)).toBe(false)
      expect(complianceDefault('vpcFlowLogRetentionDays', 90, 365, profile)).toBe(90)
      expect(complianceDefault('privateAppSubnets', undefined, false, profile)).toBe(true)
      expect(complianceDefault('privateAppSubnets', false, false, profile)).toBe(false)
    }
    expect(complianceDefault('vpcFlowLogs', undefined, false, false)).toBe(false)
    expect(complianceDefault('privateAppSubnets', undefined, false, false)).toBe(false)
  })

  test('both turn ALB WAF, access logs, and deletion protection on (stacksjs/stacks#3622)', () => {
    for (const key of ['albWaf', 'albAccessLogs', 'albDeletionProtection'] as const) {
      expect(COMPLIANCE_PROFILES.soc2[key]).toBe(true)
      expect(COMPLIANCE_PROFILES.hipaa[key]).toBe(true)
      for (const profile of ['soc2', 'hipaa'] as const) {
        expect(complianceDefault(key, undefined, false, profile)).toBe(true)
        expect(complianceDefault(key, false, false, profile)).toBe(false)
      }
      expect(complianceDefault(key, undefined, false, false)).toBe(false)
    }
  })
})

describe('where a profile\'s production rules apply (stacksjs/stacks#3616)', () => {
  test('a deployed environment is anything but a developer\'s machine or a test', () => {
    for (const env of ['production', 'prod', 'staging', 'stage', ' Production ', 'live'])
      expect([env, isDeployedEnvironment(env)]).toEqual([env, true])
    for (const env of [undefined, '', '  ', 'local', 'dev', 'development', 'test', 'testing', 'LOCAL'])
      expect([env, isDeployedEnvironment(env)]).toEqual([env, false])
  })

  test('a public APP_URL is a deployment whatever APP_ENV says, as for the dashboard gate (stacksjs/stacks#2275)', () => {
    // `.env.example` ships APP_ENV=development, and an app deployed from it keeps that name.
    for (const [env, url] of [['development', 'https://app.example.com'], [undefined, 'app.example.com'], ['local', 'http://10.0.0.5:3000'], ['qa', 'https://qa.example.com']] as const)
      expect([env, url, isDeployedEnvironment(env, url)]).toEqual([env, url, true])
    // A URL only this machine answers to is a developer's machine.
    for (const [env, url] of [['development', 'http://localhost:3000'], ['local', 'https://stacks.localhost'], [undefined, 'stacks.localhost'], ['development', 'https://app.test'], ['local', 'http://127.0.0.1:3000'], ['dev', 'http://[::1]:3000']] as const)
      expect([env, url, isDeployedEnvironment(env, url)]).toEqual([env, url, false])
    // A deployment's name is never overruled by its URL, and an unreadable URL leaves the name to decide.
    expect(isDeployedEnvironment('production', 'http://localhost:3000')).toBe(true)
    expect(isDeployedEnvironment('development', 'http://')).toBe(false)
    expect(isDeployedEnvironment('development', '  ')).toBe(false)
  })

  test('the profile\'s production rules apply only where the app is deployed', () => {
    expect(deployedComplianceProfile({ APP_ENV: 'production' }, 'hipaa')).toBe('hipaa')
    expect(deployedComplianceProfile({ APP_ENV: 'staging' }, 'soc2')).toBe('soc2')
    expect(deployedComplianceProfile({ APP_ENV: 'development', APP_URL: 'https://app.example.com' }, 'hipaa')).toBe('hipaa')
    expect(deployedComplianceProfile({ APP_ENV: 'local' }, 'hipaa')).toBe(false)
    expect(deployedComplianceProfile({ APP_ENV: 'local', APP_URL: 'https://stacks.localhost' }, 'hipaa')).toBe(false)
    expect(deployedComplianceProfile({}, 'hipaa')).toBe(false)
    expect(deployedComplianceProfile({ APP_ENV: 'production' }, false)).toBe(false)
    // With no profile passed, the app's.
    config.compliance.profile = 'soc2'
    expect(deployedComplianceProfile({ APP_ENV: 'production' })).toBe('soc2')
    config.compliance.profile = false
    expect(deployedComplianceProfile({ APP_ENV: 'production' })).toBe(false)
  })

  test('a host on this machine is loopback or a Unix socket', () => {
    for (const host of ['localhost', 'LOCALHOST', '127.0.0.1', '127.1.2.3', '::1', '[::1]', '/var/run/postgresql'])
      expect([host, isLocalHost(host)]).toEqual([host, true])
    for (const host of [undefined, '', 'db', 'db.internal', 'localhost.example.com', '10.0.0.5', '127.0.0.256', '0.0.0.0', '//share/db'])
      expect([host, isLocalHost(host)]).toEqual([host, false])
  })

  test('STACKS_SECURITY_HEADERS_DISABLE is ignored where the production rules apply', () => {
    const disable = { STACKS_SECURITY_HEADERS_DISABLE: 'true' }
    expect(securityHeadersDisabled({ ...disable, APP_ENV: 'production' }, 'hipaa')).toBe(false)
    expect(securityHeadersDisabled({ ...disable, APP_ENV: 'staging' }, 'soc2')).toBe(false)
    expect(securityHeadersDisabled({ ...disable, APP_ENV: 'development', APP_URL: 'https://app.example.com' }, 'hipaa')).toBe(false)
    // Honoured on a developer's machine, and with no profile, as before.
    expect(securityHeadersDisabled({ ...disable, APP_ENV: 'local' }, 'hipaa')).toBe(true)
    expect(securityHeadersDisabled({ ...disable, APP_ENV: 'production' }, false)).toBe(true)
    // Only `true` turns them off, as before.
    expect(securityHeadersDisabled({ STACKS_SECURITY_HEADERS_DISABLE: '1', APP_ENV: 'local' }, false)).toBe(false)
    expect(securityHeadersDisabled({ APP_ENV: 'local' }, false)).toBe(false)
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
    expect(validateConfig({ compliance: { profile: 'gdpr' } } as never)).toEqual([])
    config.compliance.profile = 'gdpr'
    expect(complianceProfile()).toBe('gdpr')
    expect(deployedComplianceProfile({ APP_ENV: 'production' }, 'gdpr')).toBe('gdpr')
  })

  test('no profile is the default, in the framework and in the app config a new project gets', async () => {
    expect(defaults.compliance.profile).toBe(false)
    const app = (await import(resolve(import.meta.dir, '../../../../../config/compliance.ts'))).default
    expect(app.profile).toBe(false)
  })
})

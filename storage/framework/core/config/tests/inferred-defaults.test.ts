import { describe, expect, test } from 'bun:test'
import { deriveProjectDefaults, FRAMEWORK_DEFAULTS } from '../src/defaults'

describe('deriveProjectDefaults', () => {
  test('infers app name, local url, and fallback sender from package.json when env is empty', () => {
    const derived = deriveProjectDefaults({
      packageName: '@hq/log-viewer',
      env: () => undefined,
    })
    expect(derived).toEqual({
      name: 'Log Viewer',
      slug: 'log-viewer',
      url: 'log-viewer.localhost',
      env: 'local',
      debug: true,
      emailFromName: 'Log Viewer',
      emailFromAddress: FRAMEWORK_DEFAULTS.noReplyEmail,
    })
  })

  test('infers sender domain from public APP_URL and forces debug off in production', () => {
    const envMap: Record<string, string> = {
      APP_NAME: 'BugHQ',
      APP_ENV: 'production',
      APP_URL: 'https://www.bughq.org',
      DEBUG: 'true',
    }
    const derived = deriveProjectDefaults({
      packageName: 'bughq',
      env: key => envMap[key],
    })
    expect(derived).toEqual({
      name: 'BugHQ',
      slug: 'bughq',
      url: 'https://www.bughq.org',
      env: 'production',
      debug: false,
      emailFromName: 'BugHQ',
      emailFromAddress: 'no-reply@bughq.org',
    })
  })

  test('respects explicit MAIL_FROM_NAME, MAIL_FROM_ADDRESS, and DEBUG=false overrides', () => {
    const envMap: Record<string, string> = {
      APP_NAME: 'LogHQ',
      APP_ENV: 'staging',
      APP_URL: 'https://loghq.org',
      DEBUG: 'false',
      MAIL_FROM_NAME: 'LogHQ Alerts',
      MAIL_FROM_ADDRESS: 'alerts@loghq.org',
    }
    const derived = deriveProjectDefaults({
      packageName: 'loghq',
      env: key => envMap[key],
    })
    expect(derived.debug).toBe(false)
    expect(derived.emailFromName).toBe('LogHQ Alerts')
    expect(derived.emailFromAddress).toBe('alerts@loghq.org')
  })

  test('falls back to Stacks defaults when package.json name is missing', () => {
    const derived = deriveProjectDefaults({ env: () => undefined })
    expect(derived.name).toBe('Stacks')
    expect(derived.url).toBe('stacks.localhost')
    expect(derived.emailFromAddress).toBe(FRAMEWORK_DEFAULTS.noReplyEmail)
  })
})

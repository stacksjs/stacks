import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { deriveProjectDefaults, FRAMEWORK_DEFAULTS } from '../src/defaults'
import { mergeLoadedConfigSection } from '../src/overrides'

const tempProjects: string[] = []

afterEach(() => {
  for (const dir of tempProjects.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

function withEnv<T>(updates: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {}
  for (const key of Object.keys(updates))
    saved[key] = process.env[key]

  try {
    for (const [key, value] of Object.entries(updates)) {
      if (value === undefined)
        delete process.env[key]
      else
        process.env[key] = value
    }

    return fn()
  }
  finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined)
        delete process.env[key]
      else
        process.env[key] = value
    }
  }
}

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

describe('mergeLoadedConfigSection (stacksjs/stacks#3791)', () => {
  test('preserves env-inferred app fields when a partial config/app.ts omits them', () => {
    const merged = withEnv({
      APP_NAME: 'EnvBugHQ',
      APP_ENV: 'production',
      APP_URL: 'https://bughq.org',
      DEBUG: 'true',
      APP_KEY: 'base64:secret-key-3791',
      APP_MAINTENANCE: 'true',
      APP_COMING_SOON: 'true',
      APP_COMING_SOON_SECRET: 'preview-token',
    }, () => mergeLoadedConfigSection('app', {
      name: 'BugHQ',
      timezone: 'UTC',
      key: undefined,
    }) as Record<string, unknown>)

    expect(merged.name).toBe('BugHQ')
    expect(merged.timezone).toBe('UTC')
    expect(merged.env).toBe('production')
    expect(merged.url).toBe('https://bughq.org')
    expect(merged.debug).toBe(false)
    expect(merged.key).toBe('base64:secret-key-3791')
    expect(merged.maintenanceMode).toBe(true)
    expect(merged.comingSoonMode).toBe(true)
    expect(merged.comingSoonSecret).toBe('preview-token')
  })

  test('lets explicit values in config/app.ts override env-inferred defaults and leaves unset env to defaults', () => {
    const explicit = withEnv({
      APP_NAME: 'EnvName',
      APP_ENV: 'production',
      DEBUG: 'false',
      APP_KEY: 'env-key',
    }, () => mergeLoadedConfigSection('app', {
      env: 'staging',
      debug: true,
      key: 'explicit-key',
    }) as Record<string, unknown>)

    expect(explicit.name).toBe('EnvName')
    expect(explicit.env).toBe('staging')
    expect(explicit.debug).toBe(true)
    expect(explicit.key).toBe('explicit-key')

    const unsetEnv = withEnv({
      APP_NAME: undefined,
      APP_ENV: undefined,
      APP_URL: undefined,
      DEBUG: undefined,
      APP_KEY: 'only-key',
      APP_MAINTENANCE: undefined,
      APP_COMING_SOON: undefined,
      APP_COMING_SOON_SECRET: undefined,
    }, () => mergeLoadedConfigSection('app', {
      name: 'LocalApp',
    }) as Record<string, unknown>)

    expect(unsetEnv).toEqual({ name: 'LocalApp', key: 'only-key' })
    expect(unsetEnv.env).toBeUndefined()
    expect(unsetEnv.debug).toBeUndefined()

    // Explicit `key: undefined` (for example `key: env.APP_KEY` when APP_KEY is unset) keeps property presence
    // when another env var triggers overlay, so pre-load shape assertions never drop declared keys.
    const unsetKeyWithOtherEnv = withEnv({
      APP_ENV: 'testing',
      APP_KEY: undefined,
      DEBUG: undefined,
    }, () => mergeLoadedConfigSection('app', {
      name: 'Stacks',
      key: undefined,
    }) as Record<string, unknown>)

    expect(unsetKeyWithOtherEnv).toHaveProperty('key')
    expect(unsetKeyWithOtherEnv.key).toBeUndefined()
    expect(unsetKeyWithOtherEnv.env).toBe('testing')
  })

  test('preserves env-inferred email sender on partial config/email.ts without clobbering explicit overrides', () => {
    const partial = withEnv({
      APP_NAME: 'BugHQ',
      APP_URL: 'https://bughq.org',
      MAIL_FROM_NAME: undefined,
      MAIL_FROM_ADDRESS: undefined,
    }, () => mergeLoadedConfigSection('email', {
      default: 'ses',
      from: { name: 'BugHQ Alerts' },
    }) as { default: string, from: { name: string, address: string } })

    expect(partial.default).toBe('ses')
    expect(partial.from).toEqual({
      name: 'BugHQ Alerts',
      address: 'no-reply@bughq.org',
    })
  })

  test('end-to-end overridesReady retains APP_KEY, APP_ENV, DEBUG, and email sender for minimal config files', () => {
    const project = mkdtempSync(join(tmpdir(), 'stacks-config-3791-'))
    tempProjects.push(project)
    mkdirSync(join(project, 'config'))
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'bughq' }))
    writeFileSync(join(project, 'config/app.ts'), [
      'export default {',
      '  name: "BugHQ",',
      '  description: "Error tracking",',
      '  timezone: "UTC",',
      '}',
      '',
    ].join('\n'))
    writeFileSync(join(project, 'config/email.ts'), [
      'export default {',
      '  default: "ses",',
      '}',
      '',
    ].join('\n'))

    const configIndexUrl = pathToFileURL(join(import.meta.dir, '../src/index.ts')).href
    writeFileSync(join(project, 'verify.ts'), [
      `const { config, overridesReady } = await import(${JSON.stringify(configIndexUrl)})`,
      'await overridesReady',
      'console.log(JSON.stringify({',
      '  name: config.app.name,',
      '  env: config.app.env,',
      '  debug: config.app.debug,',
      '  key: config.app.key,',
      '  url: config.app.url,',
      '  timezone: config.app.timezone,',
      '  emailDefault: config.email.default,',
      '  emailFrom: config.email.from,',
      '}))',
    ].join('\n'))

    const prodEnv = {
      ...process.env,
      SKIP_CONFIG_VALIDATION: 'true',
      SKIP_CONFIG_CACHE: 'true',
      APP_ENV: 'production',
      APP_KEY: 'base64:prod-key-3791',
      APP_URL: 'https://bughq.org',
      DEBUG: 'true',
      MAIL_FROM_NAME: 'BugHQ Mailer',
      MAIL_FROM_ADDRESS: 'alerts@bughq.org',
    }
    const prodRun = Bun.spawnSync({
      cmd: [process.execPath, 'verify.ts'],
      cwd: project,
      env: prodEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(prodRun.exitCode, prodRun.stderr.toString()).toBe(0)
    expect(JSON.parse(prodRun.stdout.toString().trim())).toEqual({
      name: 'BugHQ',
      env: 'production',
      debug: false,
      key: 'base64:prod-key-3791',
      url: 'https://bughq.org',
      timezone: 'UTC',
      emailDefault: 'ses',
      emailFrom: { name: 'BugHQ Mailer', address: 'alerts@bughq.org' },
    })

    // When APP_ENV and DEBUG are unset, static defaults (`local`, `debug: true`) still apply while APP_KEY survives.
    const localEnv: Record<string, string | undefined> = {
      ...process.env,
      SKIP_CONFIG_VALIDATION: 'true',
      SKIP_CONFIG_CACHE: 'true',
      APP_KEY: 'base64:local-key-3791',
    }
    delete localEnv.APP_ENV
    delete localEnv.DEBUG
    delete localEnv.APP_URL
    delete localEnv.APP_NAME
    delete localEnv.MAIL_FROM_NAME
    delete localEnv.MAIL_FROM_ADDRESS

    const localRun = Bun.spawnSync({
      cmd: [process.execPath, 'verify.ts'],
      cwd: project,
      env: localEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(localRun.exitCode, localRun.stderr.toString()).toBe(0)
    const localOut = JSON.parse(localRun.stdout.toString().trim()) as Record<string, unknown>
    expect(localOut.name).toBe('BugHQ')
    expect(localOut.env).toBe('local')
    expect(localOut.debug).toBe(true)
    expect(localOut.key).toBe('base64:local-key-3791')
  })
})

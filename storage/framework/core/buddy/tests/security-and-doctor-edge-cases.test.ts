import { describe, expect, test } from 'bun:test'
import { evaluateProductionReadiness } from '../src/commands/doctor'
import {
  buildBuddyAuditArgs,
  isAuditFailOn,
  isAuditFormat,
  isAuditSeverity,
  isFailOnSeverity,
  parseChecks,
} from '../src/commands/security'

describe('buddy security command narrow validation', () => {
  test('type guards strictly accept only valid literal values', () => {
    expect(isFailOnSeverity('critical')).toBe(true)
    expect(isFailOnSeverity('none')).toBe(true)
    expect(isFailOnSeverity('moderate')).toBe(false)
    expect(isFailOnSeverity('')).toBe(false)

    expect(isAuditFormat('pretty')).toBe(true)
    expect(isAuditFormat('sarif')).toBe(true)
    expect(isAuditFormat('xml')).toBe(false)

    expect(isAuditSeverity('moderate')).toBe(true)
    expect(isAuditSeverity('medium')).toBe(false)

    expect(isAuditFailOn('none')).toBe(true)
    expect(isAuditFailOn('fatal')).toBe(false)
  })

  test('parseChecks normalizes whitespace/case and rejects unknown check names', () => {
    const known = ['dependencies', 'secrets', 'code'] as const
    expect(parseChecks(undefined, '--only', known)).toBeUndefined()
    expect(parseChecks(' Dependencies , CODE ', '--only', known)).toEqual(['dependencies', 'code'])
    expect(() => parseChecks('dependencies,madeup', '--only', known)).toThrow('unknown check "madeup"')
  })

  test('buildBuddyAuditArgs builds exact argv and rejects invalid options', () => {
    const args = buildBuddyAuditArgs({
      format: 'sarif',
      severity: 'moderate',
      failOn: 'high',
      directOnly: true,
      fix: true,
      githubSummary: true,
      output: 'out.sarif',
    }, '/tmp/app')

    expect(args.slice(0, 10)).toEqual([
      'bunx',
      '@buddysh/buddy',
      'audit',
      '/tmp/app',
      '--format',
      'sarif',
      '--severity',
      'moderate',
      '--fail-on',
      'high',
    ])
    expect(args).toContain('--direct-only')
    expect(args).toContain('--fix')
    expect(args).toContain('--github-summary')
    expect(args).toContain('--output')

    expect(() => buildBuddyAuditArgs({ format: 'yaml' }, '/tmp/app')).toThrow('unknown format')
    expect(() => buildBuddyAuditArgs({ severity: 'extreme' }, '/tmp/app')).toThrow('unknown severity')
    expect(() => buildBuddyAuditArgs({ failOn: 'all' }, '/tmp/app')).toThrow('unknown severity')
  })
})

describe('buddy doctor --production readiness evaluator edge cases', () => {
  const validProd = {
    APP_ENV: 'production',
    APP_DEBUG: 'false',
    APP_KEY: 'base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    APP_URL: 'https://app.example.com',
    DB_CONNECTION: 'postgres',
    CACHE_DRIVER: 'redis',
    SESSION_DRIVER: 'database',
  } as const

  test('passes all checks for a properly hardened production environment', () => {
    const results = evaluateProductionReadiness(validProd)
    expect(results.every(r => r.status === 'pass')).toBe(true)
  })

  test('fails on missing, short, or placeholder APP_KEY', () => {
    for (const badKey of [undefined, '', 'changeme', 'secret', 'base64:', 'short-key-123']) {
      const results = evaluateProductionReadiness({ ...validProd, APP_KEY: badKey })
      const keyCheck = results.find(r => r.name === 'Production APP_KEY')
      expect(keyCheck?.status).toBe('fail')
    }
  })

  test('fails when APP_DEBUG or DEBUG is enabled in any truthy form', () => {
    for (const truthy of ['true', 'TRUE', '1', 'yes']) {
      const results = evaluateProductionReadiness({ ...validProd, APP_DEBUG: truthy })
      expect(results.find(r => r.name === 'Production APP_DEBUG')?.status).toBe('fail')

      const nativeDebugResults = evaluateProductionReadiness({ ...validProd, APP_DEBUG: 'false', DEBUG: truthy })
      expect(nativeDebugResults.find(r => r.name === 'Production APP_DEBUG')?.status).toBe('fail')
    }
  })

  test('fails on missing, non-HTTPS, loopback, or malformed APP_URL', () => {
    const badUrls = [
      undefined,
      '',
      'http://app.example.com',
      'https://localhost',
      'https://localhost:3000',
      'https://127.0.0.1',
      'https://[::1]',
      'https://sub.localhost',
      'javascript:alert(1)',
      'not-a-url',
    ]
    for (const badUrl of badUrls) {
      const results = evaluateProductionReadiness({ ...validProd, APP_URL: badUrl })
      expect(results.find(r => r.name === 'Production APP_URL')?.status).toBe('fail')
    }
  })

  test('warns on non-production APP_ENV, unset DB_CONNECTION, and memory cache/session drivers', () => {
    const results = evaluateProductionReadiness({
      ...validProd,
      APP_ENV: 'development',
      DB_CONNECTION: '',
      CACHE_DRIVER: 'memory',
    })
    expect(results.find(r => r.name === 'Production APP_ENV')?.status).toBe('warn')
    expect(results.find(r => r.name === 'Production Database')?.status).toBe('warn')
    expect(results.find(r => r.name === 'Production State')?.status).toBe('warn')
  })
})

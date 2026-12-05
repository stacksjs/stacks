import { describe, expect, it } from 'bun:test'
import {
  HQ_SERVICE_ENV_KEYS,
  HQ_SERVICE_LABELS,
  HQ_SERVICE_NAMES,
  HQ_SERVICE_REGISTRY,
  hqService,
  hqServiceConnectionDefaults,
  isHqServiceName,
} from '../src/registry'

describe('hq service registry deep edge cases', () => {
  it('maintains consistent registry invariants across all HQ services', () => {
    expect(HQ_SERVICE_NAMES.length).toBeGreaterThanOrEqual(8)
    const seenUrls = new Set<string>()
    const seenUrlEnvs = new Set<string>()

    for (const name of HQ_SERVICE_NAMES) {
      expect(isHqServiceName(name)).toBe(true)
      const def = hqService(name)
      expect(def).toBe(HQ_SERVICE_REGISTRY[name])
      expect(HQ_SERVICE_LABELS[name]).toBe(def.label)
      expect(def.defaultUrl).toMatch(/^https:\/\//)
      expect(seenUrls.has(def.defaultUrl)).toBe(false)
      seenUrls.add(def.defaultUrl)
      expect(seenUrlEnvs.has(def.urlEnv)).toBe(false)
      seenUrlEnvs.add(def.urlEnv)
      expect(def.capabilities.length).toBeGreaterThan(0)
      expect(HQ_SERVICE_ENV_KEYS).toContain(def.urlEnv)
    }

    expect(isHqServiceName('unknownhq')).toBe(false)
    expect(isHqServiceName('')).toBe(false)
    expect(isHqServiceName('BUGHQ')).toBe(false)
  })

  it('computes connection defaults honoring env overrides and falling back to defaultUrl', () => {
    const env: Record<string, string | undefined> = {
      SUPPORTHQ_URL: 'https://custom.support.example',
      SUPPORTHQ_KEY: 'sk_live_1',
      SUPPORTHQ_READ_KEY: 'rk_live_1',
      SUPPORTHQ_PROJECT_ID: 'proj_1',
      REPORTSHQ_LICENSE: 'lic_123',
    }
    const defaults = hqServiceConnectionDefaults(name => env[name])
    expect(defaults.supporthq.url).toBe('https://custom.support.example')
    expect(defaults.supporthq.key).toBe('sk_live_1')
    expect(defaults.supporthq.readKey).toBe('rk_live_1')
    expect(defaults.supporthq.project).toBe('proj_1')
    expect(defaults.reportshq.url).toBe('https://reportshq.org')
    expect(defaults.reportshq.license).toBe('lic_123')
    expect(defaults.bughq.url).toBe('https://bughq.org')
  })
})

import { describe, expect, it } from 'bun:test'
import { extractConnectGrant, getHqDefaultThemes, HQ_DEFAULT_THEMES, isSafeExternalUrl, makeProfileId, normalizeHostUrl, parseUsageMeters, renderInfoPlist } from '../src/index'

describe('@stacksjs/desktop-build hq-client & plist', () => {
  it('supports minimumSystemVersion in renderInfoPlist', () => {
    const { xml } = renderInfoPlist({
      appName: 'AnalyticsHQ',
      bundleId: 'org.analyticshq.desktop',
      version: '1.0.0',
      executable: 'AnalyticsHQ',
      ownsLauncher: true,
      minimumSystemVersion: '13.0',
    })
    expect(xml).toContain('<key>LSMinimumSystemVersion</key><string>13.0</string>')
  })

  it('extracts nested project object without stringifying to [object Object]', () => {
    const grant = extractConnectGrant({
      project: { id: 'site-123', name: 'Marketing' },
      ingestKey: 'ing_abc',
      readKey: 'rk_xyz',
      dashboardUrl: 'https://analyticshq.org/dashboard?site=site-123',
    })
    expect(grant).toEqual({
      projectId: 'site-123',
      projectName: 'Marketing',
      ingestKey: 'ing_abc',
      readKey: 'rk_xyz',
      dashboardUrl: 'https://analyticshq.org/dashboard?site=site-123',
    })
  })

  it('parses top-level array usage meters with m.meter', () => {
    const meters = parseUsageMeters([
      { meter: 'pageviews', used: 4200, limit: 100000, period: '2026-12', state: 'ok' },
    ])
    expect(meters).toHaveLength(1)
    expect(meters[0]?.meter).toBe('pageviews')
    expect(meters[0]?.label).toBe('pageviews')
    expect(meters[0]?.used).toBe(4200)
    expect(meters[0]?.limit).toBe(100000)
  })

  it('normalizes host URLs, builds deterministic profile IDs, and validates external URLs', () => {
    expect(normalizeHostUrl('analyticshq.org/dashboard')).toBe('https://analyticshq.org')
    expect(normalizeHostUrl('localhost:3000')).toBe('http://localhost:3000')
    expect(makeProfileId('analyticshq', 'https://analyticshq.org', 'site-1')).toBe('analyticshq:analyticshq.org:site-1')
    expect(isSafeExternalUrl('https://analyticshq.org')).toBe(true)
    expect(isSafeExternalUrl('javascript:alert(1)')).toBe(false)
    expect(isSafeExternalUrl('file:///etc/passwd')).toBe(false)
  })

  it('assigns distinct Rex light and dark default themes across all 13 HQ products', () => {
    const entries = Object.entries(HQ_DEFAULT_THEMES)
    expect(entries).toHaveLength(13)
    const lights = entries.map(([, pair]) => pair.light)
    const darks = entries.map(([, pair]) => pair.dark)
    expect(new Set(lights).size).toBe(entries.length)
    expect(new Set(darks).size).toBe(entries.length)
    expect(getHqDefaultThemes('bughq')).toEqual({ light: 'terracotta-noon', dark: 'oxblood-library' })
  })
})

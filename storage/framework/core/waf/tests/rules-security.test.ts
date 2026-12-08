import { describe, expect, test } from 'bun:test'
import { renderWafRules } from '../src/rules'

describe('WAF rules security hardening', () => {
  test('drops "/" bypass path, normalizes paths, and anchors bypass rules to segment boundaries', () => {
    const rendered = renderWafRules(
      {
        rules: ['dummy.conf'],
        bypassPaths: ['/', '/foo/..', '/health', '/api/v1.0/webhooks'],
        exclusions: [{ ruleId: 942100, pathPattern: '^/admin/sql$' }],
      },
      () => '# dummy',
    )

    expect(rendered.warnings.some(w => w.includes('"/"'))).toBe(true)
    expect(rendered.text).not.toContain('@beginsWith /')
    expect(rendered.text).toContain('SecRule REQUEST_FILENAME "@rx ^/health(?:/|$)"')
    expect(rendered.text).toContain('t:urlDecodeUni,t:normalizePath,ctl:ruleEngine=Off')
    expect(rendered.text).toContain('^/api/v1\\\\.0/webhooks(?:/|$)')
    expect(rendered.text).toContain('t:urlDecodeUni,t:normalizePath,ctl:ruleRemoveById=942100')
  })
})

import { describe, expect, test } from 'bun:test'
import { renderWafRules } from '../src'

describe('@stacksjs/waf SecLang rule rendering edge cases', () => {
  test('renderWafRules refuses empty rule file lists rather than silently running an inert firewall', () => {
    expect(() => renderWafRules({})).toThrow(/names no rule files/)
    expect(() => renderWafRules({ rules: [] })).toThrow(/names no rule files/)
  })

  test('renderWafRules escapes quotes, backslashes, and CRLF in bypassPaths and exclusions to prevent SecLang injection', () => {
    const rendered = renderWafRules({
      rules: ['/etc/crs/crs-setup.conf', '/etc/crs/rules/REQUEST-942.conf'],
      bypassPaths: ['/health" "id:1,ctl:ruleEngine=Off\r\nSecRuleEngine Off'],
      exclusions: [
        { ruleId: 942100, pathPattern: '^/api/search"\\nSecRuleEngine Off' },
        { ruleId: 942110 },
        { ruleId: 0 },
        { ruleId: -5 },
        { ruleId: 1.5 },
      ],
      allowedMethods: ['GET', 'POST', 'GET; DROP', 'lowercase', 'PUT\nSecRuleEngine Off'],
    }, () => '# mock rule')

    expect(rendered.dataDir).toBe('/etc/crs/rules')
    // No injected bare SecRuleEngine Off directive on its own line
    expect(rendered.text).not.toMatch(/^SecRuleEngine Off$/m)
    // Invalid ruleIds and malformed HTTP methods are dropped with warnings
    expect(rendered.warnings.length).toBeGreaterThanOrEqual(6)
    expect(rendered.text).toContain('tx.allowed_methods=GET POST')
    expect(rendered.text).toContain('SecRuleRemoveById 942110')
    expect(rendered.text).not.toContain('SecRuleRemoveById 0')
    expect(rendered.text).not.toContain('SecRuleRemoveById -5')
  })
})

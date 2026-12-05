import { describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import { alias } from '../src/index'

describe('@stacksjs/alias Round 5 completeness', () => {
  const newPackages = [
    'compliance',
    'defaults',
    'deploy',
    'malware',
    'mobile',
    'settings',
    'shell',
    'support',
    'support-elements',
    'telephony',
    'waf',
  ]

  it('includes all newly added core packages and subpath wildcards', () => {
    for (const pkg of newPackages) {
      expect(alias[`@stacksjs/${pkg}`]).toBeDefined()
      expect(alias[`stacks/${pkg}`]).toBe(alias[`@stacksjs/${pkg}`])
      expect(alias[`@stacksjs/${pkg}/*`]).toBeDefined()
      expect(alias[`stacks/${pkg}/*`]).toBe(alias[`@stacksjs/${pkg}/*`])
      expect(existsSync(alias[`@stacksjs/${pkg}`]!)).toBe(true)
    }

    for (const subpathPkg of ['features', 'pagination', 'model-meta', 'action-runner']) {
      expect(alias[`@stacksjs/${subpathPkg}/*`]).toBeDefined()
      expect(alias[`stacks/${subpathPkg}/*`]).toBe(alias[`@stacksjs/${subpathPkg}/*`])
    }
  })
})

import { describe, expect, it } from 'bun:test'
import { isDeployedEnvironment, isDeveloperEnvironment, withIndexingRule } from '../src/deployed-environment'
import { applyResponseHeaders } from '../src/response-headers'

const NOINDEX = 'noindex, nofollow'

describe('which environments are deployed', () => {
  it('counts every name a project may give one', () => {
    for (const name of ['production', 'prod', 'staging', 'Stage', 'development', 'qa', 'preview', 'eu-west'])
      expect(isDeployedEnvironment(name)).toBe(true)
    for (const name of ['', 'local', 'test', 'testing', ' LOCAL '])
      expect(isDeployedEnvironment(name)).toBe(false)
  })

  it('takes only the developer names for a developer\'s machine', () => {
    for (const name of ['', 'local', 'dev', 'development', 'test'])
      expect(isDeveloperEnvironment(name)).toBe(true)
    for (const name of ['production', 'live', 'stage', 'qa', 'preview'])
      expect(isDeveloperEnvironment(name)).toBe(false)
  })
})

describe('keeping an environment out of search results', () => {
  it('marks every page outside production', () => {
    const rules = withIndexingRule({ '/assets/*': { 'Cache-Control': 'max-age=60' } }, undefined, 'staging')
    const page = new Response('x')
    applyResponseHeaders(new Request('https://staging.app.test/pricing'), page, rules)
    expect(page.headers.get('x-robots-tag')).toBe(NOINDEX)

    const asset = new Response('x')
    applyResponseHeaders(new Request('https://staging.app.test/assets/app.js'), asset, rules)
    expect(asset.headers.get('cache-control')).toBe('max-age=60')
  })

  it('leaves production, and a machine nobody can reach, alone', () => {
    const rules = { '/a': { X: '1' } }
    for (const name of ['production', 'prod', 'live', 'local', ''])
      expect(withIndexingRule(rules, undefined, name)).toBe(rules)
  })

  it('does what the app says, and lets its own rule win', () => {
    expect(withIndexingRule(undefined, true, 'staging')).toBeUndefined()
    expect(withIndexingRule(undefined, false, 'production')).toEqual({ '/*': { 'X-Robots-Tag': NOINDEX } })
    expect(withIndexingRule({ '/*': { 'X-Robots-Tag': 'noarchive' } }, undefined, 'qa')).toEqual({ '/*': { 'X-Robots-Tag': 'noarchive' } })
  })
})

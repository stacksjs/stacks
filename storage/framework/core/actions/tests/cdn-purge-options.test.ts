import { describe, expect, it } from 'bun:test'
import { parseCdnPurgeArgs } from '../src/cdn/purge-options'

// `buddy cdn:purge` (stacksjs/stacks#3567).
describe('cdn:purge arguments', () => {
  it('collects comma-separated and repeated URLs, tags and prefixes', () => {
    expect(parseCdnPurgeArgs(['--url', 'https://a.test/x,https://a.test/y', '--url=https://a.test/z', '--tag', 'suggest', '--prefix', '/v1/suggest']))
      .toEqual({ urls: ['https://a.test/x', 'https://a.test/y', 'https://a.test/z'], tags: ['suggest'], prefixes: ['/v1/suggest'] })
  })

  it('purges everything with --all alone', () => {
    expect(parseCdnPurgeArgs(['--all'])).toEqual({ everything: true })
    expect(() => parseCdnPurgeArgs(['--all', '--tag', 'x'])).toThrow('--all')
  })

  it('refuses an empty purge and a URL without its scheme', () => {
    expect(() => parseCdnPurgeArgs([])).toThrow('Name what to purge')
    expect(() => parseCdnPurgeArgs(['--url', 'a.test/x'])).toThrow('full URLs')
  })
})

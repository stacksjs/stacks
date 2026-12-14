import { describe, expect, it } from 'bun:test'
import { isPrivateAddress, outboundUrlProblem, redactUrlSecrets } from '../src/outbound'

describe('@stacksjs/security outbound hardening', () => {
  it('blocks IPv6 benchmarking (2001:2::/48) and .arpa suffixes', () => {
    expect(isPrivateAddress('2001:2::1')).toBe(true)
    expect(outboundUrlProblem('https://foo.in-addr.arpa/hook')?.reason).toBe('private')
    expect(outboundUrlProblem('https://hooks.slack.com/services/T1/B1/secret')).toBeNull()
  })

  it('redacts path and query secrets from webhook URLs for logging', () => {
    expect(redactUrlSecrets('https://hooks.slack.com/services/T000/B000/SUPERSECRET?token=abc'))
      .toBe('https://hooks.slack.com')
    expect(redactUrlSecrets('not a url')).toBe('[invalid-url]')
  })
})

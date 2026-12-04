import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'bun:test'
import { envLines, readCallback } from '../src/authorize'
import { resolveBlueskyService } from '../src/drivers/bluesky'
import { LinkedInApiError, LinkedInPublishingDriver } from '../src/drivers/linkedin'
import { retryAfterMs } from '../src/errors'
import { isSafeHandoffTarget } from '../src/handoff'
import { verifyIdToken } from '../src/id-token'
import { classifySocialError } from '../src/publish-errors'

describe('socials hardening', () => {
  it('rejects private/loopback PDS endpoints in Bluesky DID documents and matches handles case-insensitively', async () => {
    const privatePds = await resolveBlueskyService('alice.example', {
      fetchJson: async (url) => {
        if (url.includes('resolveHandle')) return { did: 'did:plc:abc123' }
        return {
          id: 'did:plc:abc123',
          alsoKnownAs: ['at://Alice.Example'],
          service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://127.0.0.1' }],
        }
      },
    })
    expect(privatePds).toBeUndefined()

    const publicPds = await resolveBlueskyService('alice.example', {
      fetchJson: async (url) => {
        if (url.includes('resolveHandle')) return { did: 'did:plc:abc123' }
        return {
          id: 'did:plc:abc123',
          alsoKnownAs: ['at://Alice.Example'],
          service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.com/' }],
        }
      },
    })
    expect(publicPds).toBe('https://pds.example.com')
  })

  it('rejects unsafe LinkedIn uploadUrl targets before sending bearer credentials', async () => {
    const originalFetch = globalThis.fetch
    let putCalled = false
    // eslint-disable-next-line pickier/no-unused-vars
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        putCalled = true
        return new Response('', { status: 201 })
      }
      return new Response(JSON.stringify({
        value: {
          uploadUrl: 'http://169.254.169.254/latest/meta-data/',
          image: 'urn:li:image:123',
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    try {
      const driver = new LinkedInPublishingDriver()
      await expect(driver.uploadImage('tok', 'urn:li:person:1', new Uint8Array([1, 2, 3]), 'image/jpeg'))
        .rejects.toBeInstanceOf(LinkedInApiError)
      expect(putCalled).toBe(false)
    }
    finally {
      globalThis.fetch = originalFetch
    }
  })

  it('prioritizes 5xx/408 and 403 over generic media words in error classification', () => {
    expect(classifySocialError({ status: 503, body: '{"message":"Image upload service temporarily unavailable"}' }).kind).toBe('temporary')
    expect(classifySocialError({ status: 408, body: '{"message":"Video upload timed out"}' }).kind).toBe('temporary')
    expect(classifySocialError({ status: 403, body: '{"message":"Not allowed to upload video media"}' }).kind).toBe('permission')
  })

  it('ignores non-finite numeric Retry-After values', () => {
    const headers = new Headers({ 'retry-after': '9'.repeat(400) })
    expect(retryAfterMs(headers, { rateLimited: true, now: 1_000_000 })).toBeUndefined()
  })

  it('rejects credentials in allowed-host handoff targets', () => {
    expect(isSafeHandoffTarget('https://app.example.com/done', ['app.example.com'])).toBe(true)
    expect(isSafeHandoffTarget('https://evil:pw@app.example.com/done', ['app.example.com'])).toBe(false)
    expect(isSafeHandoffTarget('https://evil@app.example.com/done', ['app.example.com'])).toBe(false)
  })

  it('rejects mismatched state on error callbacks and newlines in envLines', () => {
    expect(readCallback('http://127.0.0.1:7731/callback?error=access_denied&state=wrong', 'expected')).toMatchObject({
      ok: false,
      reason: 'state-mismatch',
    })
    expect(() => envLines('main', 'twitter', { accessToken: 'ok\nINJECTED=1' })).toThrow('newline')
  })

  it('rejects non-object JWT header segments', async () => {
    const nullSegment = Buffer.from('null').toString('base64url')
    await expect(verifyIdToken(`${nullSegment}.${nullSegment}.sig`, {
      jwksUrl: 'https://example.com/keys',
      issuer: 'https://example.com',
      audience: 'client-1',
    })).rejects.toThrow('header is not valid JSON')
  })
})

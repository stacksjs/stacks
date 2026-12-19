import { describe, expect, it } from 'bun:test'
import { config } from '@stacksjs/config'
import { resolveCheckoutUrl } from '../src/billable/checkout'
import { isVerifiedSocialEmail } from '../../socials/src/types'
import { evaluateSameOriginRequest } from '../../../defaults/app/Middleware/SameOrigin'

describe('upstream payments, socials, and same-origin fixes', () => {
  it('resolves scheme-less config.app.url and relative checkout paths', () => {
    const prev = (config as { app?: { url?: string } }).app?.url
    try {
      ;(config as { app: { url: string } }).app.url = 'analyticshq.org'
      expect(resolveCheckoutUrl('/dashboard?upgraded=1')).toBe('https://analyticshq.org/dashboard?upgraded=1')
      expect(resolveCheckoutUrl('analyticshq.org/pricing')).toBe('https://analyticshq.org/pricing')
    }
    finally {
      if (prev !== undefined)
        (config as { app: { url: string } }).app.url = prev
    }
  })

  it('fails closed on null/undefined/false social emailVerified', () => {
    expect(isVerifiedSocialEmail({ emailVerified: true })).toBe(true)
    expect(isVerifiedSocialEmail({ emailVerified: false })).toBe(false)
    expect(isVerifiedSocialEmail({ emailVerified: null })).toBe(false)
    expect(isVerifiedSocialEmail({})).toBe(false)
  })

  it('accepts scheme-less APP_URL in SameOrigin middleware', () => {
    const prev = process.env.APP_URL
    try {
      process.env.APP_URL = 'analyticshq.org'
      const req = new Request('http://127.0.0.1:3008/api/sites', {
        method: 'POST',
        headers: {
          origin: 'https://analyticshq.org',
          cookie: 'auth-token=abc',
        },
      })
      expect(evaluateSameOriginRequest(req)).toEqual({ allowed: true, reason: 'same-origin' })
    }
    finally {
      if (prev === undefined) delete process.env.APP_URL
      else process.env.APP_URL = prev
    }
  })
})

import { describe, expect, test } from 'bun:test'
import { inspectLinkSpoof, stripUrlTrackingParams } from '../src/url-hygiene'

describe('url-hygiene', () => {
  test('strips utm and ad/email click-tracking query params while keeping legitimate params', () => {
    const res = stripUrlTrackingParams('https://example.com/docs?page=2&utm_source=newsletter&utm_medium=email&fbclid=abc123&mc_eid=xyz')
    expect(res.url).toBe('https://example.com/docs?page=2')
    expect(res.stripped).toEqual(['utm_source', 'utm_medium', 'fbclid', 'mc_eid'])
  })

  test('detects spoofed domain display text and dangerous schemes', () => {
    const spoof = inspectLinkSpoof('https://paypal.com/verify', 'https://evil-billing.ru/login')
    expect(spoof.suspicious).toBe(true)
    expect(spoof.displayDomain).toBe('paypal.com')
    expect(spoof.targetDomain).toBe('evil-billing.ru')

    const safeSub = inspectLinkSpoof('stripe.com/dashboard', 'https://dashboard.stripe.com/payments')
    expect(safeSub.suspicious).toBe(false)

    const fileLabel = inspectLinkSpoof('Q4-Invoice.pdf', 'https://files.acme.com/dl/123')
    expect(fileLabel.suspicious).toBe(false)

    const jsLink = inspectLinkSpoof('Click here', 'javascript:alert(1)')
    expect(jsLink.suspicious).toBe(true)
  })
})

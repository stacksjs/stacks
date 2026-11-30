import { describe, expect, test } from 'bun:test'
import { classifyAgent, isPageviewRequest, referrerHost } from '../src'

describe('@stacksjs/analytics capture & classification edge cases', () => {
  test('isPageviewRequest filters non-GETs, assets, API/internal routes, non-HTML accepts, and bots/crawlers', () => {
    const browserHeaders = new Headers({
      'accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
      'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
    })

    expect(isPageviewRequest('GET', '/pricing', browserHeaders)).toBe(true)
    expect(isPageviewRequest('POST', '/pricing', browserHeaders)).toBe(false)
    expect(isPageviewRequest('GET', '/assets/app.js', browserHeaders)).toBe(false)
    expect(isPageviewRequest('GET', '/favicon.ico', browserHeaders)).toBe(false)
    expect(isPageviewRequest('GET', '/api/users', browserHeaders)).toBe(false)
    expect(isPageviewRequest('GET', '/__debugbar', browserHeaders)).toBe(false)
    expect(isPageviewRequest('GET', '/_stx/chunk.js', browserHeaders)).toBe(false)

    // JSON-only XHR fetch is not a pageview
    expect(isPageviewRequest('GET', '/pricing', new Headers({
      'accept': 'application/json',
      'user-agent': 'Mozilla/5.0 Chrome/126.0',
    }))).toBe(false)

    // Missing UA or bots/headless monitors are excluded
    expect(isPageviewRequest('GET', '/pricing', new Headers({ accept: 'text/html' }))).toBe(false)
    for (const botUa of ['Googlebot/2.1', 'curl/8.7.1', 'python-requests/2.31', 'HeadlessChrome/125']) {
      expect(isPageviewRequest('GET', '/pricing', new Headers({ 'accept': 'text/html', 'user-agent': botUa }))).toBe(false)
    }
  })

  test('classifyAgent returns narrowed device and browser literals across major UAs', () => {
    expect(classifyAgent('Mozilla/5.0 (iPad; CPU OS 17_0) AppleWebKit/605 Safari/604.1')).toEqual({ device: 'tablet', browser: 'safari' })
    expect(classifyAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) CriOS/125.0 Mobile/15E148 Safari/604.1')).toEqual({ device: 'mobile', browser: 'chrome' })
    expect(classifyAgent('Mozilla/5.0 (Windows NT 10.0) Chrome/125.0 Edg/125.0')).toEqual({ device: 'desktop', browser: 'edge' })
    expect(classifyAgent('Mozilla/5.0 (X11; Linux x86_64) Gecko/20100101 Firefox/126.0')).toEqual({ device: 'desktop', browser: 'firefox' })
    expect(classifyAgent('')).toEqual({ device: 'desktop', browser: 'other' })
  })

  test('referrerHost strips self-referrals case-insensitively and returns null for malformed URLs', () => {
    expect(referrerHost('https://docs.example.com/guide', 'app.example.com')).toBe('docs.example.com')
    expect(referrerHost('https://APP.EXAMPLE.COM/login', 'app.example.com')).toBeNull()
    expect(referrerHost('not-a-valid-url', 'app.example.com')).toBeNull()
    expect(referrerHost(null, 'app.example.com')).toBeNull()
  })
})

import { describe, expect, test } from 'bun:test'
import type { EnhancedRequest } from '@stacksjs/bun-router'
import { enhanceRequest } from '../src/stacks-router'

function requestWith(
  input: Record<string, unknown> = {},
  options: { headers?: HeadersInit, method?: string, params?: Record<string, string>, url?: string } = {},
): EnhancedRequest {
  const request = new Request(options.url ?? 'https://example.test/items?query=search', {
    headers: options.headers,
    method: options.method ?? 'POST',
  }) as EnhancedRequest
  request.jsonBody = input
  request.params = options.params ?? {}
  return enhanceRequest(request)
}

describe('request input contract', () => {
  test('provides every typed casting and collection helper', () => {
    const request = requestWith({
      empty: '',
      invalidDate: 'not-a-date',
      publishedAt: '2026-07-31T12:00:00Z',
      status: 'published',
      tags: ['stacks', 'typescript'],
    })
    const statuses = { Draft: 'draft', Published: 'published' } as const

    expect(Object.hasOwn(request, 'keys')).toBe(false)
    expect(request.keys().sort()).toEqual([
      'empty',
      'invalidDate',
      'publishedAt',
      'query',
      'status',
      'tags',
    ])
    expect(request.date('publishedAt')?.toISOString()).toBe('2026-07-31T12:00:00.000Z')
    expect(request.date('invalidDate')).toBeNull()
    expect(request.enum('status', statuses)).toBe('published')
    expect(request.collect<string>('tags').toArray()).toEqual(['stacks', 'typescript'])
    expect(request.isValue('status', 'published')).toBe(true)
  })

  test('enum() resolves only the enum\'s own keys, never Object.prototype members', () => {
    const statuses = { Draft: 'draft', Published: 'published' }
    expect(requestWith({ status: 'Draft' }).enum('status', statuses)).toBe('draft')
    for (const status of ['constructor', 'toString', '__proto__', 'hasOwnProperty'])
      expect(requestWith({ status }).enum('status', statuses), status).toBeNull()
  })

  test('float() reads every decimal form Number() does, and nothing looser', () => {
    const request = requestWith({ half: '.5', plus: '+2.5', trailing: '5.', hex: '0x10', inf: 'Infinity' })
    expect(request.float('half', -1)).toBe(0.5)
    expect(request.float('plus', -1)).toBe(2.5)
    expect(request.float('trailing', -1)).toBe(5)
    expect(request.float('hex', -1)).toBe(-1)
    expect(request.float('inf', -1)).toBe(-1)
  })

  test('an Accept entry with q=0 is refused, not matched', () => {
    const refused = requestWith({}, { headers: { accept: 'application/json;q=0, text/html' } })
    expect(refused.accepts('application/json')).toBe(false)
    expect(refused.accepts('text/html')).toBe(true)
    expect(refused.wantsJson()).toBe(false)
    expect(refused.expectsJson()).toBe(false)

    const wanted = requestWith({}, { headers: { accept: 'application/vnd.api+json; q=0.9' } })
    expect(wanted.wantsJson()).toBe(true)
    expect(wanted.accepts('application/vnd.api+json')).toBe(true)
  })

  test('merges input and runs conditional callbacks', () => {
    const request = requestWith({ empty: '', name: 'Stacks' })
    const calls: string[] = []

    request.merge({ role: 'admin' })
    request.whenHas<string>('name', value => calls.push(`has:${value}`))
    request.whenHas('missing', () => calls.push('unexpected'), () => calls.push('missing'))
    request.whenFilled<string>('name', value => calls.push(`filled:${value}`))
    request.whenFilled('empty', () => calls.push('unexpected'), () => calls.push('empty'))

    expect(request.get('role')).toBe('admin')
    expect(calls).toEqual(['has:Stacks', 'missing', 'filled:Stacks', 'empty'])
  })

  test('supports route, method, browser, and empty-input utilities', () => {
    const request = requestWith({}, {
      headers: {
        'user-agent': 'Stacks Test Browser',
        'x-forwarded-for': '203.0.113.10',
      },
      method: 'PATCH',
      params: { id: '42' },
    })

    expect(request.getParams()).toEqual({ id: '42' })
    expect(request.getMethod()).toBe('PATCH')
    expect(request.browser()).toBe('Stacks Test Browser')
    expect(request.ipForRateLimit()).toBe('203.0.113.10')
    expect(request.isEmpty()).toBe(false)
    expect(requestWith({}, { url: 'https://example.test/items' }).isEmpty()).toBe(true)
  })

  /*
   * This layer does NOT decode. It used to, because bun-router handed back the
   * raw path segment; bun-router 0.1.6 decodes where it assigns the param, so
   * decoding again here would be the second pass - and `%2520` would reach an
   * action as a space. A double decode is how a filter that rejects `../` gets
   * walked past, so "exactly once" is the property worth pinning, and this is
   * the layer that has to not do it.
   *
   * The end-to-end behaviour - a real request, decoded once - is covered in
   * `hot-path.test.ts`.
   */
  test('passes route parameters through without decoding them again', () => {
    const request = requestWith({}, {
      params: {
        id: 'disk%3Amessage%2520name.html',
        malformed: 'value%2',
      },
    })

    expect(request.getParams()).toEqual({
      id: 'disk%3Amessage%2520name.html',
      malformed: 'value%2',
    })
    expect(request.get('id')).toBe('disk%3Amessage%2520name.html')
  })

  test('flashes all, selected, and excluded input on the request', () => {
    const request = requestWith({ email: 'hello@example.com', password: 'secret', remember: true })

    request.flashInputOnly(['email'])
    expect(request.old('email')).toBe('hello@example.com')
    expect(request.old('password')).toBeUndefined()

    request.flashInputExcept(['password'])
    expect(request.old('remember')).toBe(true)
    expect(request.old('password', 'redacted')).toBe('redacted')

    request.flashInput()
    expect(request.old('email')).toBe('hello@example.com')
    expect(request.old('password')).toBeUndefined()

    request.flashInputExcept(['email'])
    expect(request.old('remember')).toBe(true)
    expect(request.old('password')).toBeUndefined()
  })

  test('leaves nested secrets out of what it flashes', () => {
    const request = requestWith({ user: { name: 'Ada', apiKey: 'k' }, cards: [{ brand: 'visa', card_number: '4242' }] })
    request.flashInput()
    expect(request.old('user')).toEqual({ name: 'Ada' })
    expect(request.old('cards')).toEqual([{ brand: 'visa' }])
  })
})

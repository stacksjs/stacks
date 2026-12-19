import { describe, expect, it } from 'bun:test'
import { AssertableJson } from '../src/assertable-json'
import { createFeatureTestResponse } from '../src/feature'

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): ReturnType<typeof createFeatureTestResponse> {
  return createFeatureTestResponse(new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  }))
}

describe('AssertableJson', () => {
  it('supports where, whereNot, whereType, whereAll, whereAllType, and whereContains', () => {
    const json = AssertableJson.from({
      id: 42,
      score: 9.5,
      name: 'Ada Lovelace',
      active: true,
      nickname: null,
      tags: ['math', 'computing'],
      meta: { role: 'admin', level: 3 },
    })

    json
      .where('id', 42)
      .where('name', val => typeof val === 'string' && val.startsWith('Ada'))
      .whereNot('name', 'Bob')
      .whereType('id', 'integer')
      .whereType('score', 'double')
      .whereType('nickname', ['string', 'null'])
      .whereAll({ active: true, 'meta.role': 'admin' })
      .whereAllType({ tags: 'array', meta: 'object' })
      .whereContains('tags', 'computing')
      .whereContains('name', 'Lovelace')
      .interacted()
  })

  it('enforces strict interacted key verification unless .etc() is called', () => {
    const strict = AssertableJson.from({ id: 1, name: 'Ada', secret: 'hidden' })
    strict.where('id', 1).where('name', 'Ada')
    expect(() => strict.interacted()).toThrow(/Unexpected properties.*secret/)

    strict.etc().interacted()
  })

  it('supports has, hasAll, hasAny, missing, missingAll, count, first, and each', () => {
    const json = AssertableJson.from({
      meta: { total: 2, page: 1 },
      users: [
        { id: 1, name: 'Ada', admin: true },
        { id: 2, name: 'Grace', admin: false },
      ],
    })

    json
      .hasAll(['meta', 'users'])
      .hasAny(['meta', 'nonexistent'])
      .missing('deleted_at')
      .missingAll(['token', 'password'])
      .count('users', 2)
      .has('meta', (meta) => {
        meta.where('total', 2).where('page', 1)
      })
      .has('users', 2, (firstUser) => {
        firstUser.where('id', 1).where('name', 'Ada').etc()
      })
      .interacted()

    // Nested strictness check
    const nestedStrict = AssertableJson.from({ user: { id: 1, extra: true } })
    expect(() => {
      nestedStrict.has('user', user => user.where('id', 1))
    }).toThrow(/Unexpected properties.*extra/)

    // Array root with count, first, and each
    const list = AssertableJson.from([
      { id: 1, role: 'admin' },
      { id: 2, role: 'member' },
    ])
    list.count(2).each((item) => {
      item.whereType('id', 'integer').whereType('role', 'string')
    }).interacted()

    const listFirst = AssertableJson.from([
      { id: 10, title: 'First' },
      { id: 20, title: 'Second' },
    ])
    listFirst.has(2).first((item) => {
      item.where('id', 10).where('title', 'First')
    }).interacted()
  })

  it('throws descriptive errors on assertion mismatches', () => {
    const json = AssertableJson.from({ id: 1, name: 'Ada', tags: ['a'] })
    expect(() => json.where('id', 2)).toThrow(/Expected 2, got 1/)
    expect(() => json.where('missing', 1)).toThrow(/does not exist/)
    expect(() => json.whereNot('id', 1)).toThrow(/expected not to equal 1/)
    expect(() => json.whereType('id', 'string')).toThrow(/is of type "integer"/)
    expect(() => json.whereContains('tags', 'z')).toThrow(/to contain "z"/)
    expect(() => json.missing('id')).toThrow(/unexpectedly present/)
    expect(() => json.hasAny(['nope', 'alsoNope'])).toThrow(/at least one/)
  })
})

describe('FeatureTestResponse assertions', () => {
  it('supports assertJson with partial objects AND AssertableJson callbacks', async () => {
    const res = jsonResponse({
      id: 7,
      user: { id: 1, name: 'Ada', role: 'admin' },
      tags: ['ts', 'bun'],
    })

    // Backward-compatible partial object
    await res.assertJson({ id: 7, user: { name: 'Ada' } })

    // Fluent AssertableJson closure
    await res.assertJson((json) => {
      json
        .where('id', 7)
        .has('user', u => u.where('id', 1).where('name', 'Ada').where('role', 'admin'))
        .whereContains('tags', 'bun')
    })

    // Strict check inside closure fails on unexpected property
    await expect(res.assertJson((json) => {
      json.where('id', 7)
    })).rejects.toThrow(/Unexpected properties/)
  })

  it('supports assertExactJson, assertJsonPath, assertJsonMissingPath, assertJsonCount, assertJsonFragment, assertJsonMissing', async () => {
    const payload = {
      status: 'ok',
      data: [
        { id: 1, title: 'Alpha', author: { name: 'Ada' } },
        { id: 2, title: 'Beta', author: { name: 'Grace' } },
      ],
    }
    const res = jsonResponse(payload)

    await res.assertExactJson({
      data: [
        { author: { name: 'Ada' }, title: 'Alpha', id: 1 },
        { id: 2, title: 'Beta', author: { name: 'Grace' } },
      ],
      status: 'ok',
    })
    await expect(res.assertExactJson({ status: 'ok' })).rejects.toThrow(/assertExactJson/)

    await res.assertJsonPath('data.0.author.name', 'Ada')
    await res.assertJsonPath('data.1.id', val => Number(val) > 1)
    await expect(res.assertJsonPath('data.0.id', 99)).rejects.toThrow(/assertJsonPath/)

    await res.assertJsonMissingPath('data.0.secret')
    await expect(res.assertJsonMissingPath('status')).rejects.toThrow(/assertJsonMissingPath/)

    await res.assertJsonCount(2, 'data')
    await expect(res.assertJsonCount(3, 'data')).rejects.toThrow(/assertJsonCount/)

    await res.assertJsonFragment({ name: 'Grace' })
    await expect(res.assertJsonFragment({ name: 'Nobody' })).rejects.toThrow(/assertJsonFragment/)

    await res.assertJsonMissing({ title: 'Gamma' })
    await expect(res.assertJsonMissing({ title: 'Alpha' })).rejects.toThrow(/assertJsonMissing/)
  })

  it('supports assertJsonStructure including nested objects and wildcards', async () => {
    const res = jsonResponse({
      meta: { total: 2, page: 1 },
      data: [
        { id: 1, title: 'One', tags: [{ slug: 'a' }] },
        { id: 2, title: 'Two', tags: [{ slug: 'b' }] },
      ],
    })

    await res.assertJsonStructure([
      'meta',
      { meta: ['total', 'page'] },
      { data: { '*': ['id', 'title', { tags: { '*': ['slug'] } }] } },
    ])

    await expect(res.assertJsonStructure(['meta', 'missing_key'])).rejects.toThrow(/missing_key/)
    await expect(res.assertJsonStructure({ data: { '*': ['id', 'nope'] } })).rejects.toThrow(/data\.0\.nope/)
  })

  it('supports assertJsonValidationErrors and assertJsonMissingValidationErrors', async () => {
    const res = jsonResponse({
      message: 'Validation failed',
      errors: {
        email: ['The email field is required.', 'Must be a valid email.'],
        password: ['Must be at least 8 characters.'],
      },
    }, 422)

    res.assertUnprocessable()
    await res.assertJsonValidationErrors('email')
    await res.assertJsonValidationErrors(['email', 'password'])
    await res.assertJsonValidationErrors({
      email: 'required',
      password: /8 characters/,
    })
    await res.assertJsonMissingValidationErrors('name')
    await res.assertJsonMissingValidationErrors(['name', 'age'])

    await expect(res.assertJsonValidationErrors('name')).rejects.toThrow(/validation error exists for 'name'/)
    await expect(res.assertJsonValidationErrors({ email: 'wrong message' })).rejects.toThrow(/did not match/)
    await expect(res.assertJsonMissingValidationErrors('email')).rejects.toThrow(/unexpected validation error/)
    await expect(res.assertJsonMissingValidationErrors()).rejects.toThrow(/expected no validation errors/)

    const okRes = jsonResponse({ ok: true }, 200)
    await okRes.assertJsonMissingValidationErrors()
  })

  it('supports all HTTP status shorthands and assertRedirect', () => {
    createFeatureTestResponse(new Response('ok', { status: 200 })).assertOk()
    createFeatureTestResponse(new Response('created', { status: 201 })).assertCreated()
    createFeatureTestResponse(new Response('accepted', { status: 202 })).assertAccepted()
    createFeatureTestResponse(new Response(null, { status: 204 })).assertNoContent()
    createFeatureTestResponse(new Response('unauth', { status: 401 })).assertUnauthorized()
    createFeatureTestResponse(new Response('forbidden', { status: 403 })).assertForbidden()
    createFeatureTestResponse(new Response('not found', { status: 404 })).assertNotFound()
    createFeatureTestResponse(new Response('invalid', { status: 422 })).assertUnprocessable()

    const redirect = createFeatureTestResponse(new Response(null, {
      status: 302,
      headers: { Location: 'https://example.com/dashboard?tab=1' },
    }))
    redirect.assertRedirect()
    redirect.assertRedirect('/dashboard?tab=1')
    redirect.assertRedirect('https://example.com/dashboard?tab=1')
    expect(() => redirect.assertRedirect('/login')).toThrow(/Expected redirect/)
    expect(() => createFeatureTestResponse(new Response('ok', { status: 200 })).assertRedirect()).toThrow(/redirect status/)
  })

  it('supports assertCookie and assertCookieMissing including multiple and expired cookies', () => {
    const headers = new Headers()
    headers.append('Set-Cookie', 'session=abc123; Path=/; HttpOnly')
    headers.append('Set-Cookie', 'theme=dark%20mode; Path=/')
    headers.append('Set-Cookie', 'old_token=gone; Max-Age=0; Path=/')

    const res = createFeatureTestResponse(new Response('ok', { status: 200, headers }))
    res.assertCookie('session')
    res.assertCookie('session', 'abc123')
    res.assertCookie('theme', 'dark mode')
    res.assertCookieMissing('missing_cookie')
    res.assertCookieMissing('old_token')

    expect(() => res.assertCookie('session', 'wrong')).toThrow(/expected cookie 'session'/)
    expect(() => res.assertCookie('old_token')).toThrow(/missing or expired/)
    expect(() => res.assertCookieMissing('session')).toThrow(/expected cookie 'session' to be missing/)
  })

  it('supports assertSee, assertDontSee, and assertSeeInOrder with HTML escaping control', async () => {
    const res = createFeatureTestResponse(new Response(
      '<h1>Welcome &amp; Hello</h1><p>First</p><p>Second</p><p>Third</p>',
      { status: 200, headers: { 'Content-Type': 'text/html' } },
    ))

    await res.assertSee('Welcome & Hello')
    await res.assertSee('<h1>Welcome &amp; Hello</h1>', false)
    await res.assertDontSee('Forbidden')
    await res.assertDontSee('<h1>', true)
    await res.assertSeeInOrder(['First', 'Second', 'Third'])

    await expect(res.assertSee('Not Here')).rejects.toThrow(/assertSee/)
    await expect(res.assertDontSee('Second')).rejects.toThrow(/assertDontSee/)
    await expect(res.assertSeeInOrder(['Third', 'First'])).rejects.toThrow(/assertSeeInOrder/)
  })
})

it('waits for async JSON checks and propagates failures', async () => {
  const response = jsonResponse({ id: 12 })
  await response.assertJson(async (json) => {
    await Promise.resolve()
    json.where('id', 12)
  })
  await expect(response.assertJsonPath('id', async () => false)).rejects.toThrow(/predicate/)
})

it('requires top-level partial JSON keys to actually exist', async () => {
  const response = jsonResponse({})
  await expect(response.assertJson({ id: undefined })).rejects.toThrow(/id/)
  await expect(response.assertJson({ ['__proto__']: {} })).rejects.toThrow(/__proto__/)
})

it('checks explicit redirect origins while allowing path-only expectations', () => {
  const redirect = jsonResponse({}, 302, { Location: 'https://shop.example/orders' })
  redirect.assertRedirect('/orders')
  expect(() => redirect.assertRedirect('https://other.example/orders')).toThrow(/Expected redirect/)
  expect(() => jsonResponse({}, 201, { Location: '/orders' }).assertRedirect()).toThrow(/redirect status/)
})

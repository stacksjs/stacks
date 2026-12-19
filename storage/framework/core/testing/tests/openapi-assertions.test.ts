import { describe, expect, it } from 'bun:test'
import type { OpenApiSpecLike } from '../src'
import {
  assertMatchesOpenApi,
  createFeatureTestResponse,
  validateAgainstOpenApiSchema,
} from '../src'

const SAMPLE_SPEC: OpenApiSpecLike = {
  openapi: '3.1.0',
  components: {
    schemas: {
      Post: {
        type: 'object',
        required: ['id', 'title', 'status', 'tags', 'deleted_at'],
        properties: {
          id: { type: 'integer', minimum: 1 },
          title: { type: 'string', minLength: 3, maxLength: 80 },
          status: { type: 'string', enum: ['draft', 'published'] },
          tags: {
            type: 'array',
            items: { type: 'string', minLength: 1 },
          },
          deleted_at: { type: ['string', 'null'] },
          rating: { type: 'number', minimum: 0, maximum: 5 },
          legacy_note: { type: 'string', nullable: true },
        },
      },
      Choice: {
        oneOf: [
          { type: 'object', required: ['kind', 'url'], properties: { kind: { const: 'link' }, url: { type: 'string' } } },
          { type: 'object', required: ['kind', 'text'], properties: { kind: { const: 'note' }, text: { type: 'string' } } },
        ],
      },
    },
  },
  paths: {
    '/api/posts/{id}': {
      get: {
        responses: {
          200: {
            description: 'Single post',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['data'],
                  properties: {
                    data: { $ref: '#/components/schemas/Post' },
                  },
                },
              },
            },
          },
          404: {
            description: 'Not found',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['message'],
                  properties: {
                    message: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
      delete: {
        responses: {
          204: { description: 'Deleted' },
        },
      },
    },
  },
}

describe('validateAgainstOpenApiSchema', () => {
  it('validates OpenAPI 3.0 & 3.1 schemas with $ref, nullable types, bounds, and composition', () => {
    const valid = validateAgainstOpenApiSchema(
      {
        id: 10,
        title: 'OpenAPI 3.1 Guide',
        status: 'published',
        tags: ['api', 'openapi'],
        deleted_at: null,
        rating: 4.5,
        legacy_note: null,
      },
      { $ref: '#/components/schemas/Post' },
      SAMPLE_SPEC,
    )
    expect(valid.valid).toBe(true)
    expect(valid.errors).toEqual([])

    const invalid = validateAgainstOpenApiSchema(
      {
        id: 0,
        title: 'Hi',
        status: 'archived',
        tags: ['ok', ''],
        deleted_at: 123,
        rating: 9,
      },
      { $ref: '#/components/schemas/Post' },
      SAMPLE_SPEC,
    )
    expect(invalid.valid).toBe(false)
    const paths = invalid.errors.map(e => e.path)
    expect(paths).toContain('$.id')
    expect(paths).toContain('$.title')
    expect(paths).toContain('$.status')
    expect(paths).toContain('$.tags[1]')
    expect(paths).toContain('$.deleted_at')
    expect(paths).toContain('$.rating')
  })

  it('supports anyOf, oneOf, and allOf combinators', () => {
    expect(validateAgainstOpenApiSchema(
      { kind: 'link', url: 'https://stacksjs.com' },
      { $ref: '#/components/schemas/Choice' },
      SAMPLE_SPEC,
    ).valid).toBe(true)

    expect(validateAgainstOpenApiSchema(
      { kind: 'unknown' },
      { $ref: '#/components/schemas/Choice' },
      SAMPLE_SPEC,
    ).valid).toBe(false)

    const allOfSchema = {
      allOf: [
        { type: 'object', required: ['a'], properties: { a: { type: 'string' } } },
        { type: 'object', required: ['b'], properties: { b: { type: 'integer' } } },
      ],
    }
    expect(validateAgainstOpenApiSchema({ a: 'ok', b: 1 }, allOfSchema).valid).toBe(true)
    expect(validateAgainstOpenApiSchema({ a: 'ok' }, allOfSchema).valid).toBe(false)

    const anyOfSchema = {
      anyOf: [{ type: 'string' }, { type: 'integer' }],
    }
    expect(validateAgainstOpenApiSchema('hello', anyOfSchema).valid).toBe(true)
    expect(validateAgainstOpenApiSchema(42, anyOfSchema).valid).toBe(true)
    expect(validateAgainstOpenApiSchema(true, anyOfSchema).valid).toBe(false)
  })
})

describe('assertMatchesOpenApi and FeatureTestResponse integration', () => {
  it('matches path templates, status codes, and validates response bodies', () => {
    assertMatchesOpenApi(SAMPLE_SPEC, {
      method: 'GET',
      path: '/api/posts/42?include=author',
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: {
        data: {
          id: 42,
          title: 'Hello Stacks',
          status: 'draft',
          tags: ['news'],
          deleted_at: null,
        },
      },
    })

    // Undeclared status code fails loudly
    expect(() => {
      assertMatchesOpenApi(SAMPLE_SPEC, {
        method: 'GET',
        path: '/api/posts/42',
        status: 418,
        body: {},
      })
    }).toThrow(/undeclared status 418/)

    // Schema violation reports exact field path
    expect(() => {
      assertMatchesOpenApi(SAMPLE_SPEC, {
        method: 'GET',
        path: '/api/posts/42',
        status: 200,
        body: {
          data: {
            id: 42,
            title: 'x',
            status: 'draft',
            tags: [],
            deleted_at: null,
          },
        },
      })
    }).toThrow(/\$\.data\.title/)
  })

  it('works fluently on FeatureTestResponse via response.assertMatchesOpenApi()', async () => {
    const okRes = createFeatureTestResponse(new Response(JSON.stringify({
      data: {
        id: 7,
        title: 'Feature Test Integration',
        status: 'published',
        tags: ['testing'],
        deleted_at: null,
      },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    }))

    const chained = await okRes.assertMatchesOpenApi(SAMPLE_SPEC, 'GET', '/api/posts/7')
    expect(chained).toBe(okRes)

    const noContentRes = createFeatureTestResponse(new Response(null, { status: 204 }))
    await noContentRes.assertMatchesOpenApi(SAMPLE_SPEC, 'DELETE', '/api/posts/7')

    const badRes = createFeatureTestResponse(new Response(JSON.stringify({
      data: { id: 'not-an-int', title: 'Valid Title', status: 'published', tags: [], deleted_at: null },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))

    await expect(badRes.assertMatchesOpenApi(SAMPLE_SPEC, 'GET', '/api/posts/7')).rejects.toThrow(/\$\.data\.id/)
  })
})

it('applies both the referenced schema and sibling constraints', () => {
  const schema = { $ref: '#/components/schemas/Post', required: ['summary'] }
  const result = validateAgainstOpenApiSchema({ summary: 'ok' }, schema, SAMPLE_SPEC)
  expect(result.errors.map(error => error.path)).toContain('$.id')
  expect(validateAgainstOpenApiSchema({}, schema, SAMPLE_SPEC).errors.map(error => error.path)).toContain('$.summary')
})

it('checks chained response references and reports cycles', () => {
  const spec: OpenApiSpecLike = {
    components: {
      responses: {
        Alias: { $ref: '#/components/responses/Body' },
        Body: { content: { 'application/json': { schema: { type: 'integer' } } } },
        Loop: { $ref: '#/components/responses/Loop' },
      },
    },
    paths: {
      '/count': { get: { responses: {
        200: { $ref: '#/components/responses/Alias' },
        400: { $ref: '#/components/responses/Loop' },
      } } },
    },
  }
  const input = { method: 'GET', path: '/count', status: 200 }
  assertMatchesOpenApi(spec, { ...input, body: 1 })
  expect(() => assertMatchesOpenApi(spec, { ...input, body: 'one' })).toThrow(/integer/)
  expect(() => assertMatchesOpenApi(spec, { ...input, status: 400 })).toThrow(/cyclic/)
})

it('prefers the specific media range over a catch-all regardless of declaration order', () => {
  const content = {
    '*/*': {},
    'application/*': { schema: { type: 'integer' } },
  }
  const spec = { paths: { '/count': { get: { responses: { 200: { content } } } } } }
  const input = { method: 'GET', path: '/count', status: 200, body: 'one' }
  assertMatchesOpenApi(spec, { ...input, contentType: 'text/plain' })
  expect(() => assertMatchesOpenApi(spec, { ...input, contentType: 'application/json' })).toThrow(/integer/)
})

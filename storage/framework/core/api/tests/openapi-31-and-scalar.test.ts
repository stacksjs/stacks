import { describe, expect, it } from 'bun:test'
import { schema } from '@stacksjs/validation/runtime'
import {
  buildRequestBody,
  createApiDocsResponse,
  DEFAULT_SCALAR_CDN_URL,
  generateOpenApi,
  generateSchemaExample,
  inferRouteTag,
  isFileRule,
  modelDefinitionToSchema,
  normalizeNullableSchema,
  renderOpenApiTypes,
  renderScalarDocsHtml,
  ruleToSchema,
  schemaType,
} from '../src'

describe('OpenAPI 3.1 schema conversion', () => {
  it('maps nested schema.object shapes with required keys', () => {
    const nested = schema.object({
      street: schema.string().min(2).required(),
      zip: schema.string().matches(/^\d{5}$/),
      geo: schema.object({
        lat: schema.number().min(-90).max(90).required(),
        lng: schema.number().min(-180).max(180).required(),
      }).required(),
    })

    expect(ruleToSchema(nested)).toEqual({
      type: 'object',
      properties: {
        street: { type: 'string', minLength: 2 },
        zip: { type: 'string', pattern: '^\\d{5}$' },
        geo: {
          type: 'object',
          properties: {
            lat: { type: 'number', minimum: -90, maximum: 90 },
            lng: { type: 'number', minimum: -180, maximum: 180 },
          },
          required: ['lat', 'lng'],
        },
      },
      required: ['street', 'geo'],
    })
  })

  it('maps schema.array().each(...) items and array length bounds', () => {
    const tags = schema.array().min(1).max(5).each(schema.string().min(2).max(20))
    expect(ruleToSchema(tags)).toEqual({
      type: 'array',
      items: { type: 'string', minLength: 2, maxLength: 20 },
      minItems: 1,
      maxItems: 5,
    })

    const items = schema.array().each(schema.object({
      id: schema.integer().required(),
      active: schema.boolean(),
    }))
    expect(ruleToSchema(items)).toEqual({
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          active: { type: 'boolean' },
        },
        required: ['id'],
      },
    })
  })

  it('supports integer, number, boolean, date, pattern, formats, and enum', () => {
    expect(ruleToSchema(schema.integer())).toEqual({ type: 'integer' })
    expect(ruleToSchema(schema.number().integer().min(0).max(100))).toEqual({
      type: 'integer',
      minimum: 0,
      maximum: 100,
    })
    expect(ruleToSchema(schema.boolean())).toEqual({ type: 'boolean' })
    expect(ruleToSchema(schema.date())).toEqual({ type: 'string', format: 'date-time' })
    expect(ruleToSchema(schema.datetime())).toEqual({ type: 'string', format: 'date-time' })
    expect(ruleToSchema(schema.string().matches(/^[a-z0-9-]+$/i))).toEqual({
      type: 'string',
      pattern: '^[a-z0-9-]+$',
    })
    expect(ruleToSchema(schema.string().email())).toEqual({ type: 'string', format: 'email' })
    expect(ruleToSchema(schema.string().url())).toEqual({ type: 'string', format: 'uri' })
    expect(ruleToSchema({ name: 'string', rules: [{ name: 'uuid' }] })).toEqual({ type: 'string', format: 'uuid' })
    expect(ruleToSchema(schema.enum(['draft', 'published']))).toEqual({
      type: 'string',
      enum: ['draft', 'published'],
    })
  })

  it('emits OpenAPI 3.1 nullable type arrays instead of nullable: true', () => {
    expect(ruleToSchema({ name: 'string', nullable: true, rules: [{ name: 'email' }] })).toEqual({
      type: ['string', 'null'],
      format: 'email',
    })

    const normalized = normalizeNullableSchema({
      type: 'object',
      properties: {
        deleted_at: { type: 'string', format: 'date-time', nullable: true },
        tags: { type: 'array', items: { type: 'string', nullable: true } },
      },
    })
    expect(normalized).toEqual({
      type: 'object',
      properties: {
        deleted_at: { type: ['string', 'null'], format: 'date-time' },
        tags: { type: 'array', items: { type: ['string', 'null'] } },
      },
    })

    // TypeScript type generator also handles OpenAPI 3.1 type arrays
    expect(schemaType({ type: ['string', 'null'], format: 'date-time' })).toBe('string | null')
    const rendered = renderOpenApiTypes({
      openapi: '3.1.0',
      components: {
        schemas: {
          Note: {
            type: 'object',
            properties: {
              deleted_at: { type: ['string', 'null'], format: 'date-time' },
            },
            required: ['deleted_at'],
          },
        },
      },
      paths: {},
    })
    expect(rendered).toContain('"deleted_at": string | null')
  })

  it('detects file/upload rules and switches requestBody to multipart/form-data', () => {
    const avatarRule = schema.file().image().maxBytes(5_000_000).required()
    expect(isFileRule(avatarRule)).toBe(true)
    expect(ruleToSchema(avatarRule)).toEqual({ type: 'string', format: 'binary' })

    const multipartBody = buildRequestBody({
      avatar: { rule: avatarRule },
      caption: { rule: schema.string().max(140) },
    })
    expect(multipartBody.required).toBe(true)
    expect(Object.keys(multipartBody.content)).toEqual(['multipart/form-data'])
    expect(multipartBody.content['multipart/form-data']!.schema).toEqual({
      type: 'object',
      properties: {
        avatar: { type: 'string', format: 'binary' },
        caption: { type: 'string', maxLength: 140 },
      },
      required: ['avatar'],
    })

    const multiFilesBody = buildRequestBody({
      attachments: { rule: schema.array().each(schema.file()) },
    })
    expect(Object.keys(multiFilesBody.content)).toEqual(['multipart/form-data'])
    expect(multiFilesBody.content['multipart/form-data']!.schema?.properties?.attachments).toEqual({
      type: 'array',
      items: { type: 'string', format: 'binary' },
    })

    const jsonBody = buildRequestBody({
      email: { rule: schema.string().email().required() },
      age: { rule: schema.integer().min(18) },
    })
    expect(Object.keys(jsonBody.content)).toEqual(['application/json'])
    expect(jsonBody.content['application/json']!.example).toEqual({
      email: 'user@example.com',
      age: 18,
    })
  })

  it('infers route tags and generates deterministic schema examples', () => {
    expect(inferRouteTag('/api/posts')).toBe('Posts')
    expect(inferRouteTag('/api/v1/blog-posts/{id}')).toBe('Blog Posts')
    expect(inferRouteTag('/health')).toBe('Health')
    expect(inferRouteTag('/{id}')).toBe('General')
    expect(inferRouteTag('/api/posts', { tags: ['Content'] })).toBe('Content')

    const modelSchema = modelDefinitionToSchema({
      name: 'Post',
      traits: { useUuid: true, useSoftDeletes: true },
      attributes: {
        title: { required: true, validation: { rule: schema.string().min(3) } },
        status: { required: true, validation: { rule: schema.enum(['draft', 'published']) } },
      },
    })
    expect(modelSchema.properties?.deleted_at).toEqual({ type: ['string', 'null'], format: 'date-time' })
    expect(modelSchema.example).toMatchObject({
      id: 1,
      uuid: '550e8400-e293-41d4-a716-446655440000',
      title: 'example',
      status: 'draft',
    })
    expect(generateSchemaExample({ type: ['integer', 'null'], minimum: 5 })).toBe(5)
  })

  it('emits an OpenAPI 3.1.0 document with dialect, servers, tags, and optional webhooks', async () => {
    const spec = await generateOpenApi({
      write: false,
      portable: false,
      servers: [{ url: 'https://api.example.com', description: 'Production' }],
      webhooks: {
        orderPaid: {
          post: {
            summary: 'Order paid webhook',
            responses: { 200: { description: 'Acknowledged' } },
          },
        },
      },
    })

    expect(spec.openapi).toBe('3.1.0')
    expect(spec.jsonSchemaDialect).toBe('https://spec.openapis.org/oas/3.1/dialect/base')
    expect(spec.servers).toEqual([{ url: 'https://api.example.com', description: 'Production' }])
    expect(Array.isArray(spec.tags)).toBe(true)
    expect(spec.webhooks?.orderPaid?.post?.summary).toBe('Order paid webhook')
    // Ensure no OpenAPI 3.0 `nullable: true` leaks in emitted component schemas
    expect(JSON.stringify(spec.components.schemas)).not.toContain('"nullable":true')
  })
})

describe('Scalar interactive API docs UI', () => {
  it('renders a self-contained HTML page wired to specUrl and Scalar CDN', () => {
    const html = renderScalarDocsHtml({
      specUrl: '/api/openapi.json',
      title: 'Acme API',
      theme: 'moon',
      darkMode: true,
    })

    expect(html).toContain('<!doctype html>')
    expect(html).toContain('<title>Acme API</title>')
    expect(html).toContain('data-url="/api/openapi.json"')
    expect(html).toContain(DEFAULT_SCALAR_CDN_URL)
    expect(html).toContain('&quot;theme&quot;:&quot;moon&quot;')
    expect(html).toContain('&quot;darkMode&quot;:true')
    expect(html).toContain('stacks-offline-docs')
    expect(html).toContain('__stacksRenderOfflineApiDocs')
  })

  it('escapes XSS payloads in title, specUrl, cdnUrl, and embedded spec', () => {
    const html = renderScalarDocsHtml({
      title: '<script>alert("xss")</script>',
      specUrl: 'javascript:alert(1)',
      cdnUrl: 'https://cdn.example.com/scalar.js" onload="alert(1)',
      spec: {
        openapi: '3.1.0',
        info: { title: '</script><img src=x onerror=alert(1)>', version: '1.0.0' },
      },
    })

    expect(html).not.toContain('<script>alert("xss")</script>')
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;')
    expect(html).not.toContain('javascript:alert(1)')
    expect(html).toContain('data-url="/__openapi.json"')
    expect(html).not.toContain('onload="alert(1)"')
    expect(html).not.toContain('</script><img')
    expect(html).toContain('\\u003c/script\\u003e')
  })

  it('creates a Web Standard HTML Response ready to mount on StacksRouter', async () => {
    const res = createApiDocsResponse({ title: 'Stacks Reference', darkMode: false })
    expect(res).toBeInstanceOf(Response)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
    const body = await res.text()
    expect(body).toContain('<title>Stacks Reference</title>')
    expect(body).toContain('data-dark-mode="false"')
  })
})

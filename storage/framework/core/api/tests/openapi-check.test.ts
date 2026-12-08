// An application's committed OpenAPI document, kept honest in CI.
//
// `buddy generate:openapi-spec --check` compares the committed document,
// types and client with a fresh generation and lints the document. The info
// and servers an API publishes under come from config/security.ts, because
// the portable document cannot read APP_NAME or APP_URL.

import { describe, expect, it } from 'bun:test'
import { documentHeader, lintOpenApi, renderOpenApiArtifacts } from '../src/generate-openapi'

const op = (extra: Record<string, unknown> = {}) => ({ operationId: 'suggest', summary: 'Suggest', responses: { 200: { description: 'ok' }, 400: { description: 'bad' } }, ...extra }) as any

describe('lintOpenApi', () => {
  it('passes an operation with an id, a summary and an error response', () => {
    expect(lintOpenApi({ paths: { '/v1/suggest': { get: op() } } })).toEqual([])
  })

  it('names each problem with its operation', () => {
    const problems = lintOpenApi({
      paths: {
        '/a': { get: op({ operationId: undefined, summary: undefined }) },
        '/b/{id}': { get: op({ operationId: 'b', parameters: [{ name: 'id', in: 'path', required: false, schema: {} }], responses: { 200: { description: 'ok' } } }) },
        '/c': { post: op({ operationId: 'b' }) },
      },
    })
    expect(problems).toEqual([
      'GET /a: no operationId',
      'GET /a: no summary',
      'GET /b/{id}: path parameter id is not required',
      'GET /b/{id}: no error response',
      'POST /c: operationId b is also used by GET /b/{id}',
    ])
  })
})

describe('documentHeader', () => {
  it('uses the declared info and servers', () => {
    expect(documentHeader(
      { info: { title: 'MapsHQ API', version: '1', description: 'Geocoding' }, servers: [{ url: 'https://api.mapshq.org' }] },
      { appName: 'Stacks API' },
    )).toEqual({
      info: { title: 'MapsHQ API', version: '1', description: 'Geocoding' },
      servers: [{ url: 'https://api.mapshq.org' }],
    })
  })

  it('keeps the defaults when nothing is declared', () => {
    expect(documentHeader({}, { appName: 'Stacks API' })).toEqual({
      info: { title: 'Stacks API', version: '1.0.0' },
      servers: [{ url: '/', description: 'Current server' }],
    })
    expect(documentHeader({ info: { title: '  ' }, servers: [{ url: '' }] }, { appName: 'Shop API', appUrl: 'https://shop.test' })).toEqual({
      info: { title: 'Shop API', version: '1.0.0' },
      servers: [{ url: 'https://shop.test', description: 'Application server' }],
    })
  })

  it('lets servers passed to the generator win', () => {
    expect(documentHeader({ servers: [{ url: 'https://declared.test' }] }, { appName: 'x', servers: [{ url: 'https://passed.test' }] }).servers).toEqual([{ url: 'https://passed.test' }])
  })
})

describe('renderOpenApiArtifacts', () => {
  it('renders the document, its types and its client from one document', async () => {
    const spec = { openapi: '3.1.0', jsonSchemaDialect: '', info: { title: 'T', version: '1' }, servers: [], tags: [], paths: { '/v1/suggest': { get: op() } }, components: { schemas: {} } } as any
    const artifacts = await renderOpenApiArtifacts(spec)
    expect(artifacts.map(a => a.path)).toEqual(['api/openapi.json', 'api/api-types.ts', 'api/client.ts'])
    expect(JSON.parse(artifacts[0]!.content)).toEqual(spec)
    expect(artifacts[2]!.content).toContain('suggest')
  })
})

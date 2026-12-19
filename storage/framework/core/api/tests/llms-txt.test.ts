import { describe, expect, it } from 'bun:test'
import { generateLlmsTxt } from '../src/llms-txt'

describe('@stacksjs/api generateLlmsTxt', () => {
  it('generates llms.txt from config and OpenAPI spec paths', () => {
    const out = generateLlmsTxt(
      {
        title: 'Example API',
        summary: 'Precision operations platform.',
        baseUrl: 'https://api.example.com/',
        sections: [
          {
            heading: 'Docs',
            links: [{ title: 'OpenAPI', url: '/openapi.json', description: 'Machine spec' }],
          },
        ],
      },
      {
        openapi: '3.1.0',
        info: { title: 'Example', version: '1.0.0' },
        paths: {
          '/v1/fields': {
            get: { summary: 'List fields' },
            post: { summary: 'Create field' },
          },
        },
      },
    )
    expect(out).toContain('# Example API')
    expect(out).toContain('- [OpenAPI](https://api.example.com/openapi.json): Machine spec')
    expect(out).toContain('`GET /v1/fields` (https://api.example.com/v1/fields): List fields')
    expect(out).toContain('`POST /v1/fields` (https://api.example.com/v1/fields): Create field')
  })
})

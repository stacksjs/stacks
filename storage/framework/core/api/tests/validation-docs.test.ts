// What a parameter is for, in the generated document.
//
// The generator documents an operation's inputs from the action's
// `validations`, and a rule only knows what it accepts. `proximity` came out as
// `{ type: 'string', maxLength: 64 }`, which tells a caller nothing about the
// `lat,lng` it expects. A `description` and `example` on the entry, beside its
// `message`, now reach the query parameter and the body property.

import { describe, expect, it } from 'bun:test'
import { defineValidator } from '@stacksjs/validation'
import { buildRequestBody, resolveValidationsForOpenApi, validationFieldSchema, validationQueryParameters } from '../src/generate-openapi'

const rule = (extra: Record<string, unknown> = {}) => ({ name: 'string', rules: [{ name: 'max', params: { max: 64 } }], validate: () => ({ valid: true }), ...extra })

describe('validation documentation', () => {
  it('puts the description and example on the query parameter, not in its schema', () => {
    const [parameter] = validationQueryParameters({
      proximity: { rule: rule(), description: 'Bias towards this point, `lat,lng`.', example: '48.85,2.35' },
    })

    expect(parameter).toEqual({
      name: 'proximity',
      in: 'query',
      required: false,
      schema: { type: 'string', maxLength: 64 },
      description: 'Bias towards this point, `lat,lng`.',
      example: '48.85,2.35',
    })
  })

  it('documents an entry without words exactly as before', () => {
    const [parameter] = validationQueryParameters({ q: { rule: rule(), message: 'q is too long' } })
    expect(parameter).toEqual({ name: 'q', in: 'query', required: false, schema: { type: 'string', maxLength: 64 } })
  })

  it('reports a required rule as a required parameter', () => {
    const [parameter] = validationQueryParameters({ q: { rule: rule({ isRequired: true }) } })
    expect(parameter!.required).toBe(true)
  })

  it('skips a name the path already declares', () => {
    expect(validationQueryParameters({ id: { rule: rule() }, q: { rule: rule() } }, ['id']).map(p => p.name)).toEqual(['q'])
  })

  it('ignores a blank description and keeps a falsy example', () => {
    const schema = validationFieldSchema({ rule: rule(), description: '  ', example: 0 })
    expect(schema).toEqual({ type: 'string', maxLength: 64, example: 0 })
  })

  it('describes body properties in the schema itself', () => {
    const body = buildRequestBody({
      name: { rule: rule({ isRequired: true }), description: 'The key\'s label in the dashboard.', example: 'Checkout' },
    })
    const schema = (body.content['application/json'] as { schema: { properties: Record<string, unknown> }, example: unknown })

    expect(schema.schema.properties.name).toEqual({ type: 'string', maxLength: 64, description: 'The key\'s label in the dashboard.', example: 'Checkout' })
    expect(schema.example).toEqual({ name: 'Checkout' })
  })

  it('extracts OpenAPI schemas and required flags from named and inline custom validators', async () => {
    const inlineValidator = defineValidator({
      name: 'DisplayCode',
      rule: s => s.string().min(4).required(),
      description: 'Short organization code.',
      example: 'ACME',
      validate: () => true,
    })

    const resolved = await resolveValidationsForOpenApi({
      email: 'UniqueEmail',
      backupEmail: { rule: 'UniqueEmail', message: 'Enter a valid email', description: 'Backup contact email.' },
      code: inlineValidator,
      aliasCode: { rule: inlineValidator, message: 'Invalid code' },
      slug: { rule: rule(), validator: 'Unique:posts,slug', description: 'Unique slug.', example: 'hello-world' },
    })

    const body = buildRequestBody(resolved)
    const content = body.content['application/json'] as {
      schema: { properties: Record<string, Record<string, unknown>>, required?: string[] }
      example?: Record<string, unknown>
    }

    expect(content.schema.properties.email).toEqual({ type: 'string', format: 'email' })
    expect(content.schema.properties.backupEmail).toEqual({
      type: 'string',
      format: 'email',
      description: 'Backup contact email.',
    })
    expect(content.schema.properties.code).toEqual({
      type: 'string',
      minLength: 4,
      description: 'Short organization code.',
      example: 'ACME',
    })
    expect(content.schema.properties.aliasCode).toEqual({
      type: 'string',
      minLength: 4,
      description: 'Short organization code.',
      example: 'ACME',
    })
    expect(content.schema.properties.slug).toEqual({
      type: 'string',
      maxLength: 64,
      description: 'Unique slug.',
      example: 'hello-world',
    })
    expect(content.schema.required).toEqual(['email', 'backupEmail', 'code', 'aliasCode'])
    expect(content.example).toEqual({ email: 'user@example.com', backupEmail: 'user@example.com', code: 'ACME', aliasCode: 'ACME', slug: 'hello-world' })
  })
})

import { describe, expect, it } from 'bun:test'
import { createRequestContext, enterRequestScope, scopedRequestSnapshot } from '@stacksjs/config'
import { primitiveAutoImportEntries, primitiveModules } from '../src/primitive-imports'
import { FRAMEWORK_API_PATHS, isApiBoundPath, isApiBoundRequest } from '../src/proxy'
import { buildStxRequestContext } from '../src/view-context'

describe('server Round 5 fixes', () => {
  it('omits shadowed Job from primitiveModules while keeping Bus', () => {
    const queueEntry = primitiveModules.find(([pkg]) => pkg === '@stacksjs/queue')
    expect(queueEntry).toBeDefined()
    expect(queueEntry?.[1]).toEqual(['Bus'])
    const names = primitiveAutoImportEntries().map(e => e.as)
    expect(names).not.toContain('Job')
    expect(names).toContain('Bus')
  })

  it('includes /up in FRAMEWORK_API_PATHS so health checks proxy cleanly', () => {
    expect(FRAMEWORK_API_PATHS).toContain('/up')
    expect(isApiBoundPath('GET', '/up')).toBe(true)
    expect(isApiBoundPath('GET', '/up/')).toBe(true)
    expect(isApiBoundRequest(new Request('http://localhost/up'), '/up')).toBe(true)
  })

  it('exposes minted csrf on req._stxContext and integrates seamlessly with request-context', async () => {
    const req = new Request('https://app.test/dashboard') as Request & { _stxContext?: unknown, _csrfToken?: string }
    enterRequestScope(req)

    const ctx = await buildStxRequestContext(req, {
      resolveUser: () => ({ id: 42, email: 'ada@stacks.dev' }),
      env: 'production',
    })

    expect(ctx.csrf).toMatch(/^[0-9a-f]{64}$/)
    expect(req._stxContext).toEqual(ctx)
    expect(req._csrfToken).toBe(ctx.csrf)

    // Subsequent call on same request reuses the minted token
    const second = await buildStxRequestContext(req, {
      resolveUser: () => ({ id: 42, email: 'ada@stacks.dev' }),
      env: 'production',
    })
    expect(second.csrf).toBe(ctx.csrf)

    // Works seamlessly with @stacksjs/config createRequestContext()
    const requestContext = createRequestContext(scopedRequestSnapshot)
    expect(requestContext.stxContext()).toEqual(ctx)
    expect(requestContext.csrf()).toBe(ctx.csrf)
    expect(requestContext.auth()).toEqual({
      user: { id: 42, email: 'ada@stacks.dev' },
      check: true,
      guest: false,
      id: 42,
    })
    expect(requestContext.env()).toBe('production')
  })
})

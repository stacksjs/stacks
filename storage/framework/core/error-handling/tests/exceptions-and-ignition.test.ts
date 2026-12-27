import { afterEach, describe, expect, it, mock } from 'bun:test'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  buildEditorUrl,
  buildErrorMarkdown,
  buildErrorPageViewModel,
  clearCustomErrorSolutions,
  createProblemDetailsResponse,
  ErrorPageHandler,
  Exceptions,
  HttpError,
  registerErrorReporter,
  registerErrorSolution,
  report,
  rescue,
  resolveErrorSolutions,
  throwIf,
  throwUnless,
} from '../src'

class DomainNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DomainNotFoundError'
  }
}

class IgnoredBaseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IgnoredBaseError'
  }
}

class ImportantChildError extends IgnoredBaseError {
  constructor(message: string) {
    super(message)
    this.name = 'ImportantChildError'
  }
}

class ValidationFailureError extends Error {
  public status = 422
  public errors: Record<string, string[]>

  constructor(message: string, errors: Record<string, string[]>) {
    super(message)
    this.name = 'ValidationFailureError'
    this.errors = errors
  }
}

afterEach(() => {
  Exceptions.reset()
  clearCustomErrorSolutions()
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('stacks.utils.contextStorage')]
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('stacks.utils.contextFallback')]
})

describe('Exceptions declarative configurator', () => {
  it('supports dontReport, stopIgnoring, and shouldReport including inheritance', () => {
    const base = new IgnoredBaseError('noisy')
    const child = new ImportantChildError('critical')

    expect(Exceptions.shouldReport(base)).toBe(true)
    expect(Exceptions.shouldReport(child)).toBe(true)

    Exceptions.dontReport(IgnoredBaseError)
    expect(Exceptions.shouldReport(base)).toBe(false)
    expect(Exceptions.shouldReport(child)).toBe(false)

    Exceptions.stopIgnoring(ImportantChildError)
    expect(Exceptions.shouldReport(base)).toBe(false)
    expect(Exceptions.shouldReport(child)).toBe(true)

    Exceptions.stopIgnoring(IgnoredBaseError)
    expect(Exceptions.shouldReport(base)).toBe(true)
  })

  it('throttles error reports using boolean, rate, and Lottery-like decisions', () => {
    const seen: string[] = []
    Exceptions.reportable((err) => {
      seen.push(err.message)
      return false
    })

    // Boolean false suppresses
    Exceptions.throttle(() => false)
    expect(Exceptions.report(new Error('suppressed-bool'))).toBe(false)
    expect(seen).toEqual([])

    // Rate 0 suppresses, rate 1 allows
    Exceptions.reset()
    Exceptions.reportable((err) => {
      seen.push(err.message)
      return false
    })
    Exceptions.throttle(() => 0)
    expect(Exceptions.report(new Error('suppressed-rate'))).toBe(false)

    Exceptions.reset()
    Exceptions.reportable((err) => {
      seen.push(err.message)
      return false
    })
    let picks = 0
    const mockLottery = {
      choose: () => {
        picks++
        return picks % 2 === 1
      },
    }
    Exceptions.throttle(() => mockLottery)
    expect(Exceptions.report(new Error('first'))).toBe(true)
    expect(Exceptions.report(new Error('second'))).toBe(false)
    expect(Exceptions.report(new Error('third'))).toBe(true)
    expect(seen).toEqual(['first', 'third'])
  })

  it('maps domain errors to HTTP errors before reporting and rendering', async () => {
    Exceptions.map(DomainNotFoundError, err => new HttpError(404, err.message))

    const mapped = Exceptions.mapError(new DomainNotFoundError('Invoice #42 missing'))
    expect(mapped).toBeInstanceOf(HttpError)
    expect((mapped as HttpError).status).toBe(404)
    expect(mapped.message).toBe('Invoice #42 missing')

    const req = new Request('https://example.test/api/invoices/42', {
      headers: { Accept: 'application/json' },
    })
    const res = await Exceptions.render(new DomainNotFoundError('Invoice #42 missing'), req)
    expect(res).toBeDefined()
    expect(res!.status).toBe(404)
    const body = await res!.json() as { error: string, message: string }
    expect(body.error).toBe('Not Found')
    expect(body.message).toBe('Invoice #42 missing')
  })

  it('evaluates renderable callbacks in order and returns the first Response', async () => {
    Exceptions.renderable((err) => {
      if (err instanceof DomainNotFoundError) {
        return new Response('domain-404', { status: 404 })
      }
      return undefined
    })
    Exceptions.renderable(() => new Response('catch-all', { status: 500 }))

    const res1 = await Exceptions.render(new DomainNotFoundError('missing'))
    expect(res1!.status).toBe(404)
    expect(await res1!.text()).toBe('domain-404')

    const res2 = await Exceptions.render(new Error('generic'))
    expect(res2!.status).toBe(500)
    expect(await res2!.text()).toBe('catch-all')
  })

  it('runs reportable callbacks and halts propagation when returning false', () => {
    const order: string[] = []
    const detach = registerErrorReporter({
      name: 'test-default-reporter',
      report: () => {
        order.push('default-reporter')
      },
    })

    try {
      Exceptions.reportable(() => {
        order.push('first')
        return false
      })
      Exceptions.reportable(() => {
        order.push('second')
      })

      Exceptions.report(new Error('halt-me'))
      expect(order).toEqual(['first'])

      // Without returning false, propagation continues to second + default reporter
      order.length = 0
      Exceptions.reset()
      Exceptions.reportable(() => {
        order.push('first')
      })
      Exceptions.reportable(() => {
        order.push('second')
      })

      Exceptions.report(new Error('propagate-me'))
      expect(order).toEqual(['first', 'second', 'default-reporter'])
    }
    finally {
      detach()
    }
  })

  it('merges global context() callbacks and visible app Context when reporting', () => {
    const capturedContexts: Array<Record<string, unknown> | undefined> = []
    const ctxStorage = new AsyncLocalStorage<{ data: Record<string, unknown>, hidden: Record<string, unknown> }>()
    ;(globalThis as Record<symbol, unknown>)[Symbol.for('stacks.utils.contextStorage')] = ctxStorage

    Exceptions.context(() => ({ release: '1.2.3', env: 'test' }))
    Exceptions.reportable((_err, ctx) => {
      capturedContexts.push(ctx)
      return false
    })

    ctxStorage.run({ data: { tenantId: 'acme' }, hidden: { internalSecret: 'nope' } }, () => {
      Exceptions.report(new Error('boom'), { orderId: 99 })
    })

    expect(capturedContexts).toHaveLength(1)
    expect(capturedContexts[0]).toEqual({
      tenantId: 'acme',
      release: '1.2.3',
      env: 'test',
      orderId: 99,
    })
    expect(capturedContexts[0]).not.toHaveProperty('internalSecret')
  })

  it('manages dontFlash keys with secure defaults', () => {
    expect(Exceptions.getDontFlash()).toEqual([
      'current_password',
      'password',
      'password_confirmation',
    ])

    Exceptions.dontFlash(['credit_card', 'cvv'])
    Exceptions.dontFlash('api_secret')
    expect(Exceptions.getDontFlash()).toEqual([
      'current_password',
      'password',
      'password_confirmation',
      'credit_card',
      'cvv',
      'api_secret',
    ])

    Exceptions.reset()
    expect(Exceptions.getDontFlash()).toEqual([
      'current_password',
      'password',
      'password_confirmation',
    ])
  })

  it('respects shouldRenderJsonWhen predicates', async () => {
    Exceptions.shouldRenderJsonWhen((req) => Boolean(req?.url.includes('/rpc/')))

    const rpcReq = new Request('https://example.test/rpc/users')
    const webReq = new Request('https://example.test/api/users')

    expect(Exceptions.shouldRenderJson(rpcReq, new Error('x'))).toBe(true)
    expect(Exceptions.shouldRenderJson(webReq, new Error('x'))).toBe(false)

    const rpcRes = await Exceptions.render(new HttpError(403, 'Denied'), rpcReq)
    expect(rpcRes?.status).toBe(403)
    expect(rpcRes?.headers.get('Content-Type')).toContain('application/json')

    const webRes = await Exceptions.render(new HttpError(403, 'Denied'), webReq)
    expect(webRes).toBeUndefined()
  })

  it('emits RFC 9457 application/problem+json responses', async () => {
    const req = new Request('https://example.test/api/orders/123', {
      headers: { Accept: 'application/json' },
    })
    const err = new ValidationFailureError('The given data was invalid.', {
      email: ['The email field must be a valid email address.'],
    })

    const direct = createProblemDetailsResponse(err, req)
    expect(direct.status).toBe(422)
    expect(direct.headers.get('Content-Type')).toBe('application/problem+json; charset=utf-8')
    const json = await direct.json() as Record<string, unknown>
    expect(json).toEqual({
      type: 'https://stacksjs.com/docs/errors/422',
      title: 'Unprocessable Entity',
      status: 422,
      detail: 'The given data was invalid.',
      instance: '/api/orders/123',
      errors: {
        email: ['The email field must be a valid email address.'],
      },
    })

    // Also via Exceptions.useProblemDetails() + Exceptions.render()
    Exceptions.useProblemDetails(true)
    expect(Exceptions.isUsingProblemDetails()).toBe(true)
    const rendered = await Exceptions.render(new HttpError(404, 'Order not found'), req)
    expect(rendered?.status).toBe(404)
    expect(rendered?.headers.get('Content-Type')).toBe('application/problem+json; charset=utf-8')
    const renderedJson = await rendered!.json() as Record<string, unknown>
    expect(renderedJson.title).toBe('Not Found')
    expect(renderedJson.detail).toBe('Order not found')
    expect(renderedJson.instance).toBe('/api/orders/123')
  })
})

describe('rescue, throwIf, throwUnless, and report helpers', () => {
  it('supports fallback function, default Exceptions.report(), and report: false in rescue()', async () => {
    const reported: string[] = []
    Exceptions.reportable((err) => {
      reported.push(err.message)
      return false
    })

    // Sync fallback function + default reporting
    const val = rescue(
      () => { throw new Error('sync boom') },
      err => `recovered:${(err as Error).message}`,
    )
    expect(val).toBe('recovered:sync boom')
    expect(reported).toEqual(['sync boom'])

    // report: false silences reporting
    const silentVal = rescue(
      () => { throw new Error('quiet boom') },
      'default-val',
      false,
    )
    expect(silentVal).toBe('default-val')
    expect(reported).toEqual(['sync boom'])

    // Async with fallback function + custom callback
    const customSpy = mock((_err: Error) => {})
    const asyncVal = await rescue(
      async () => { throw new Error('async boom') },
      err => `async:${(err as Error).message}`,
      customSpy,
    )
    expect(asyncVal).toBe('async:async boom')
    expect(customSpy).toHaveBeenCalledTimes(1)
  })

  it('throws and returns cleanly with throwIf and throwUnless', () => {
    expect(throwIf(false, 'should not throw')).toBe(false)
    expect(() => throwIf(true, 'boom')).toThrow('boom')
    expect(() => throwIf(1, () => new HttpError(403, 'forbidden'))).toThrow(HttpError)
    expect(() => throwIf('truthy', DomainNotFoundError, 'missing item')).toThrow(DomainNotFoundError)

    const user = { id: 1, name: 'Ada' }
    expect(throwUnless(user, 'missing user')).toBe(user)
    expect(() => throwUnless(null, 'missing user')).toThrow('missing user')
    expect(() => throwUnless(undefined, () => new HttpError(401, 'unauth'))).toThrow(HttpError)
  })

  it('routes report() through Exceptions.report()', () => {
    const seen: Array<{ msg: string, ctx?: Record<string, unknown> }> = []
    Exceptions.reportable((err, ctx) => {
      seen.push({ msg: err.message, ctx })
      return false
    })

    expect(report(new Error('manual report'), { job: 'sync' })).toBe(true)
    expect(seen).toEqual([{ msg: 'manual report', ctx: { job: 'sync' } }])
  })
})

describe('Ignition dev error page polish', () => {
  it('builds clickable editor URLs for all supported editors and respects STACKS_EDITOR', () => {
    const file = '/Users/dev/app/Actions/OrderAction.ts'

    expect(buildEditorUrl(file, 42, 'vscode')).toBe('vscode://file/Users/dev/app/Actions/OrderAction.ts:42')
    expect(buildEditorUrl(file, 42, 'vscode-insiders')).toBe('vscode-insiders://file/Users/dev/app/Actions/OrderAction.ts:42')
    expect(buildEditorUrl(file, 42, 'cursor')).toBe('cursor://file/Users/dev/app/Actions/OrderAction.ts:42')
    expect(buildEditorUrl(file, 42, 'zed')).toBe('zed://file/Users/dev/app/Actions/OrderAction.ts:42')
    expect(buildEditorUrl(file, 42, 'phpstorm')).toBe(`phpstorm://open?file=${encodeURIComponent(file)}&line=42`)
    expect(buildEditorUrl(file, 42, 'webstorm')).toBe(`webstorm://open?file=${encodeURIComponent(file)}&line=42`)
    expect(buildEditorUrl(file, 42, 'idea')).toBe(`idea://open?file=${encodeURIComponent(file)}&line=42`)
    expect(buildEditorUrl(file, 42, 'sublime')).toBe('subl://open?url=file:///Users/dev/app/Actions/OrderAction.ts&line=42')

    const prev = process.env.STACKS_EDITOR
    process.env.STACKS_EDITOR = 'cursor'
    try {
      expect(buildEditorUrl(file, 10)).toBe('cursor://file/Users/dev/app/Actions/OrderAction.ts:10')
    }
    finally {
      if (prev === undefined) delete process.env.STACKS_EDITOR
      else process.env.STACKS_EDITOR = prev
    }
  })

  it('resolves built-in and custom pluggable solutions', () => {
    const appKeySolutions = resolveErrorSolutions(new Error('APP_KEY is missing or too short'))
    expect(appKeySolutions.some(s => s.command === './buddy key:generate')).toBe(true)

    const sqliteSolutions = resolveErrorSolutions(new Error('SQLITE_ERROR: no such table: users'))
    expect(sqliteSolutions.some(s => s.command === './buddy migrate' && s.title.includes('users'))).toBe(true)

    const portErr = Object.assign(new Error('listen EADDRINUSE: address already in use :::3000'), { code: 'EADDRINUSE' })
    const portSolutions = resolveErrorSolutions(portErr)
    expect(portSolutions.some(s => s.title.includes('3000'))).toBe(true)

    const envSolutions = resolveErrorSolutions(new Error('ENOENT: no such file or directory, open \'.env\''))
    expect(envSolutions.some(s => s.command?.includes('cp .env.example .env'))).toBe(true)

    const unregister = registerErrorSolution((err) => {
      if (err.message.includes('STRIPE_SECRET')) {
        return {
          title: 'Configure Stripe API credentials',
          description: 'Add STRIPE_SECRET to your .env file.',
          links: [{ label: 'Payments Docs', url: 'https://stacksjs.com/docs/payments' }],
        }
      }
      return null
    })
    const customSolutions = resolveErrorSolutions(new Error('Missing STRIPE_SECRET'))
    expect(customSolutions).toHaveLength(1)
    expect(customSolutions[0]!.title).toBe('Configure Stripe API credentials')
    unregister()
    expect(resolveErrorSolutions(new Error('Missing STRIPE_SECRET'))).toHaveLength(0)
  })

  it('displays visible Context, clickable editor links, and solutions in the rendered dev error page', async () => {
    const ctxStorage = new AsyncLocalStorage<{ data: Record<string, unknown>, hidden: Record<string, unknown> }>()
    ;(globalThis as Record<symbol, unknown>)[Symbol.for('stacks.utils.contextStorage')] = ctxStorage

    const html = await ctxStorage.run(
      {
        data: { trace_id: 'tr_999', tenant: 'acme-corp', api_key: 'should-be-redacted' },
        hidden: { internal_token: 'never-visible' },
      },
      async () => {
        const handler = new ErrorPageHandler({ editor: 'cursor', snippetLines: 0, forceDebug: true })
        return handler.render(new Error('SQLITE_ERROR: no such table: orders'), 500)
      },
    )

    expect(html).toContain('data-editor-link')
    expect(html).toContain('cursor://file/')
    expect(html).toContain('data-error-solutions')
    expect(html).toContain('./buddy migrate')
    expect(html).toContain('data-context-section')
    expect(html).toContain('acme-corp')
    expect(html).toContain('[REDACTED]')
    expect(html).not.toContain('should-be-redacted')
    expect(html).not.toContain('never-visible')
  })

  it('produces rich Copy-as-Markdown including SQL queries, routing, user, Context, solutions, and redacted request', async () => {
    const md = buildErrorMarkdown({
      statusTitle: 'Internal Server Error',
      errorName: 'DatabaseError',
      errorMessage: 'SQLITE_ERROR: no such table: invoices',
      status: 500,
      file: 'app/Actions/InvoiceAction.ts',
      line: 27,
      framework: { name: 'Stacks', version: '0.75.0' },
      request: {
        method: 'POST',
        url: 'http://localhost:3000/api/invoices',
        headers: {
          'authorization': 'Bearer top-secret',
          'content-type': 'application/json',
        },
        body: { amount: 500, password: 'my-secret-password' },
      },
      routing: {
        controller: 'Actions/InvoiceAction',
        routeName: 'invoices.store',
        middleware: ['auth', 'throttle'],
      },
      user: {
        id: 42,
        name: 'Ada Lovelace',
        email: 'ada@example.com',
      },
      context: {
        tenant: 'acme',
        secret_token: 'hidden-value',
      },
      queries: [
        { query: 'SELECT * FROM invoices WHERE user_id = ?', time: 4.25, connection: 'sqlite' },
      ],
      solutions: resolveErrorSolutions(new Error('SQLITE_ERROR: no such table: invoices')),
      frames: [
        {
          function: 'InvoiceAction.handle',
          file: 'app/Actions/InvoiceAction.ts',
          absoluteFile: '/app/Actions/InvoiceAction.ts',
          line: 27,
          isFramework: false,
        },
      ],
    })

    expect(md).toContain('## Request headers')
    expect(md).toContain('[REDACTED]')
    expect(md).not.toContain('top-secret')
    expect(md).not.toContain('my-secret-password')
    expect(md).not.toContain('hidden-value')
    expect(md).toContain('## Routing')
    expect(md).toContain('Actions/InvoiceAction')
    expect(md).toContain('invoices.store')
    expect(md).toContain('## User')
    expect(md).toContain('Ada Lovelace')
    expect(md).toContain('## Context')
    expect(md).toContain('acme')
    expect(md).toContain('## SQL Queries (1)')
    expect(md).toContain('SELECT * FROM invoices WHERE user_id = ?')
    expect(md).toContain('## Suggested Solutions')
    expect(md).toContain('./buddy migrate')
    expect(md).toContain('## Exception trace')

    // Also verify buildErrorPageViewModel exposes the richer markdown in markdownJson
    const vm = await buildErrorPageViewModel({
      error: new Error('SQLITE_ERROR: no such table: invoices'),
      status: 500,
      config: { editor: 'zed', snippetLines: 0 },
      routing: { controller: 'Actions/InvoiceAction' },
      user: { id: 7, email: 'ada@example.com' },
      queries: [{ query: 'SELECT 1', time: 1.5 }],
      context: { region: 'us-east-1' },
    })
    const parsedMd = JSON.parse(vm.markdownJson) as string
    expect(parsedMd).toContain('Actions/InvoiceAction')
    expect(parsedMd).toContain('SELECT 1')
    expect(parsedMd).toContain('us-east-1')
    expect(vm.hasSolutions).toBe(true)
    expect(vm.hasContext).toBe(true)
  })
})

describe('Exceptions class-narrowed overloads', () => {
  it('narrows error type and filters by class for renderable, reportable, and throttle', async () => {
    class PaymentDeclinedError extends Error {
      readonly declineCode: string
      constructor(message: string, declineCode: string) {
        super(message)
        this.declineCode = declineCode
      }
    }

    Exceptions.reset()
    try {
      const seenCodes: string[] = []
      Exceptions.renderable(PaymentDeclinedError, (err) => {
        // `err` is contextually narrowed to PaymentDeclinedError with zero annotations
        const code: string = err.declineCode
        return Response.json({ declined: true, code }, { status: 402 })
      })
      Exceptions.reportable(PaymentDeclinedError, (err) => {
        seenCodes.push(err.declineCode)
        return false
      })
      Exceptions.throttle(PaymentDeclinedError, err => err.declineCode === 'soft_decline' ? false : true)

      const rendered = await Exceptions.render(new PaymentDeclinedError('Card declined', 'insufficient_funds'))
      expect(rendered?.status).toBe(402)
      expect(await rendered?.json()).toEqual({ declined: true, code: 'insufficient_funds' })

      // Non-matching error passes through untouched
      const skipped = await Exceptions.render(new Error('unrelated'))
      expect(skipped).toBeUndefined()

      expect(Exceptions.report(new PaymentDeclinedError('Soft decline', 'soft_decline'))).toBe(false)
      expect(seenCodes).toEqual([])
      expect(Exceptions.report(new PaymentDeclinedError('Hard decline', 'stolen_card'))).toBe(true)
      expect(seenCodes).toEqual(['stolen_card'])
    }
    finally {
      Exceptions.reset()
    }
  })
})

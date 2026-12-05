import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ErrorPageHandler,
  errorResponse,
  isDebugErrorPageAllowed,
  renderError,
  renderErrorPage,
} from '../src/error-page'
import {
  buildErrorMarkdown,
  renderContextTabs,
} from '../src/error-page-template'
import { ErrorHandler, handleError, setLogPath } from '../src/handler'
import { HttpErrorHandler } from '../src/http'
import { registerErrorReporter } from '../src/reporters'

const originalEnv = {
  APP_ENV: process.env.APP_ENV,
  NODE_ENV: process.env.NODE_ENV,
  APP_DEBUG: process.env.APP_DEBUG,
}

afterEach(() => {
  if (originalEnv.APP_ENV === undefined) delete process.env.APP_ENV
  else process.env.APP_ENV = originalEnv.APP_ENV
  if (originalEnv.NODE_ENV === undefined) delete process.env.NODE_ENV
  else process.env.NODE_ENV = originalEnv.NODE_ENV
  if (originalEnv.APP_DEBUG === undefined) delete process.env.APP_DEBUG
  else process.env.APP_DEBUG = originalEnv.APP_DEBUG
})

describe('production debug gate', () => {
  test('renderErrorPage / renderError / errorResponse return sanitized production page in production', async () => {
    process.env.APP_ENV = 'production'
    delete process.env.APP_DEBUG

    expect(isDebugErrorPageAllowed()).toBe(false)
    expect(isDebugErrorPageAllowed({ forceDebug: true })).toBe(true)

    const secretErr = new Error('DB_PASSWORD=super-secret-leak')
    const html1 = await renderErrorPage(secretErr, 500)
    const html2 = await renderError(secretErr, 500)
    const res = await errorResponse(secretErr, 500)
    const html3 = await res.text()

    for (const html of [html1, html2, html3]) {
      expect(html).not.toContain('DB_PASSWORD=super-secret-leak')
      expect(html).toContain('Internal Server Error')
      expect(html).toContain('production-page')
    }

    // Explicit forceDebug override works in tests
    const debugHtml = await renderErrorPage(secretErr, 500, { forceDebug: true, snippetLines: 0 })
    expect(debugHtml).toContain('DB_PASSWORD=super-secret-leak')
  })

  test('APP_DEBUG=false blocks debug error pages even in development/local', async () => {
    process.env.APP_ENV = 'development'
    process.env.APP_DEBUG = 'false'

    expect(isDebugErrorPageAllowed()).toBe(false)

    const secretErr = new Error('internal-dev-secret')
    const html = await renderErrorPage(secretErr, 500)
    expect(html).not.toContain('internal-dev-secret')
    expect(html).toContain('production-page')

    const httpHandler = new HttpErrorHandler()
    const res = await httpHandler.serverError(secretErr)
    const body = await res.text()
    expect(body).not.toContain('internal-dev-secret')
    expect(body).toContain('production-page')
  })

  test('ErrorPageHandler.renderFallback redacts sensitive request and context fields', () => {
    const handler = new ErrorPageHandler({ forceDebug: true, snippetLines: 0 })
    handler.setRequest({
      method: 'POST',
      url: 'https://api.example.com/charge?api_key=sk_live_999&token=tok_abc&page=1',
      headers: {
        'Authorization': 'Bearer super-secret-jwt',
        'Cookie': 'sid=cookie-secret',
        'X-Api-Key': 'x-api-secret',
        'Accept': 'application/json',
      },
      queryParams: { api_key: 'sk_live_999', secret: 'shh', page: '1' },
      body: { password: 'pw123', token: 't999', cvv: '411', card: '4111-1111', amount: 42 },
    })
    handler.setContext({ userId: 7, secret: 'ctx-secret', nested: { password: 'nested-pw', safe: 'ok' } })

    const fallbackHtml = (handler as any).renderFallback(new Error('boom'), 500) as string
    expect(fallbackHtml).not.toContain('super-secret-jwt')
    expect(fallbackHtml).not.toContain('cookie-secret')
    expect(fallbackHtml).not.toContain('x-api-secret')
    expect(fallbackHtml).not.toContain('sk_live_999')
    expect(fallbackHtml).not.toContain('tok_abc')
    expect(fallbackHtml).not.toContain('pw123')
    expect(fallbackHtml).not.toContain('t999')
    expect(fallbackHtml).not.toContain('4111-1111')
    expect(fallbackHtml).not.toContain('ctx-secret')
    expect(fallbackHtml).not.toContain('nested-pw')
    expect(fallbackHtml).toContain('[REDACTED]')
    expect(fallbackHtml).toContain('application/json')
  })
})

describe('sensitive redaction in renderContextTabs, buildErrorMarkdown, and handleError', () => {
  test('renderContextTabs and buildErrorMarkdown redact headers, query params, URL, body, and context', () => {
    const req = {
      method: 'POST',
      url: 'https://example.com/pay?api_key=key123&token=tok456&secret=sec789&ok=yes',
      headers: {
        'Authorization': 'Bearer bearer-val',
        'Cookie': 'session=sess-val',
        'X-Api-Key': 'header-key',
        'Content-Type': 'application/json',
      },
      queryParams: { api_key: 'key123', token: 'tok456', secret: 'sec789', ok: 'yes' },
      body: { password: 'my-password', token: 'body-tok', cvv: '999', card: '424242424242', item: 'book' },
    }
    const ctx = { secret: 'top-secret', apiKey: 'k1', traceId: 'tr-1' }

    const tabsHtml = renderContextTabs({ request: req, context: ctx })
    const md = buildErrorMarkdown({
      statusTitle: 'Internal Server Error',
      errorName: 'Error',
      errorMessage: 'failed',
      status: 500,
      request: req,
      context: ctx,
      frames: [],
    })

    for (const output of [tabsHtml, md]) {
      expect(output).not.toContain('bearer-val')
      expect(output).not.toContain('sess-val')
      expect(output).not.toContain('header-key')
      expect(output).not.toContain('key123')
      expect(output).not.toContain('tok456')
      expect(output).not.toContain('sec789')
      expect(output).not.toContain('my-password')
      expect(output).not.toContain('body-tok')
      expect(output).not.toContain('999')
      expect(output).not.toContain('424242424242')
      expect(output).not.toContain('top-secret')
      expect(output).toContain('[REDACTED]')
      expect(output).toContain('book')
      expect(output).toContain('tr-1')
    }
  })

  test('handleError redacts contextData in log file and reporter payload', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'stacks-err-log-'))
    const logFile = join(tmpDir, 'errors.log')
    setLogPath(logFile)

    const captured: Array<{ context?: unknown }> = []
    const unregister = registerErrorReporter({
      name: 'test-redaction-reporter',
      report(event) {
        captured.push({ context: event.context })
      },
    })

    const prevTestEnv = ErrorHandler.isTestEnvironment
    ErrorHandler.isTestEnvironment = true
    try {
      handleError('Payment failed', {
        url: 'https://pay.test/checkout?api_key=live_secret&token=tok_xyz',
        headers: { Authorization: 'Bearer jwt-secret', Cookie: 'a=b', 'X-Api-Key': 'k-secret' },
        body: { password: 'pw', cvv: '123', card: '5555-4444', token: 't1' },
        secret: 's1',
        orderId: 'ord-42',
      })

      // Give async appendFile a tick to flush
      await new Promise(resolve => setTimeout(resolve, 50))
      const logContent = readFileSync(logFile, 'utf8')

      expect(logContent).not.toContain('live_secret')
      expect(logContent).not.toContain('tok_xyz')
      expect(logContent).not.toContain('jwt-secret')
      expect(logContent).not.toContain('k-secret')
      expect(logContent).not.toContain('5555-4444')
      expect(logContent).not.toContain('s1')
      expect(logContent).toContain('[REDACTED]')
      expect(logContent).toContain('ord-42')

      expect(captured.length).toBeGreaterThanOrEqual(1)
      const reportedJson = JSON.stringify(captured[0]!.context)
      expect(reportedJson).not.toContain('jwt-secret')
      expect(reportedJson).not.toContain('5555-4444')
      expect(reportedJson).toContain('[REDACTED]')
    }
    finally {
      unregister()
      ErrorHandler.isTestEnvironment = prevTestEnv
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})

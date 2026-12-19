import { afterEach, describe, expect, it } from 'bun:test'
import {
  buildOtlpTracePayload,
  configureTracing,
  currentTraceContext,
  flushTraces,
  formatTraceparent,
  generateSpanId,
  generateTraceId,
  getLogContext,
  isTracingExporterEnabled,
  log,
  parseTraceparent,
  registerTransport,
  resetTracing,
  runWithTraceContext,
  withSpan,
} from '../src/index'
import type { LogRecord } from '@stacksjs/types'

afterEach(() => {
  resetTracing()
  delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT
  delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
  delete process.env.OTEL_SERVICE_NAME
  delete process.env.OTEL_EXPORTER_OTLP_HEADERS
})

describe('W3C Trace Context parsing, formatting, and propagation', () => {
  it('generates valid non-zero 32-hex trace IDs and 16-hex span IDs', () => {
    const traceId = generateTraceId()
    const spanId = generateSpanId()
    expect(traceId).toMatch(/^[0-9a-f]{32}$/)
    expect(traceId).not.toBe('00000000000000000000000000000000')
    expect(spanId).toMatch(/^[0-9a-f]{16}$/)
    expect(spanId).not.toBe('0000000000000000')
  })

  it('parses and formats valid W3C traceparent and tracestate headers', () => {
    const raw = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'
    const parsed = parseTraceparent(raw, 'congo=t61rcWkgMzE')
    expect(parsed).toEqual({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      traceFlags: '01',
      sampled: true,
      traceState: 'congo=t61rcWkgMzE',
    })
    expect(formatTraceparent(parsed!)).toBe(raw)

    const unsampled = parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00')
    expect(unsampled?.sampled).toBe(false)
    expect(formatTraceparent({ traceId: parsed!.traceId, spanId: parsed!.spanId, sampled: false }))
      .toBe('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-00')
  })

  it('rejects malformed, version-ff, uppercase, and all-zero traceparent headers', () => {
    expect(parseTraceparent(null)).toBeNull()
    expect(parseTraceparent('')).toBeNull()
    expect(parseTraceparent('invalid')).toBeNull()
    expect(parseTraceparent('ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')).toBeNull()
    expect(parseTraceparent('00-00000000000000000000000000000000-00f067aa0ba902b7-01')).toBeNull()
    expect(parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01')).toBeNull()
    expect(parseTraceparent('00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01')).toBeNull()
    expect(parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra')).toBeNull()
  })

  it('propagates trace context across async boundaries and nested spans', async () => {
    expect(currentTraceContext()).toBeUndefined()
    const traceId = generateTraceId()
    const rootSpanId = generateSpanId()

    await runWithTraceContext({ traceId, spanId: rootSpanId, traceState: 'stacks=1' }, async () => {
      expect(currentTraceContext()?.traceId).toBe(traceId)
      expect(currentTraceContext()?.spanId).toBe(rootSpanId)

      const childResult = await withSpan('db.query', { 'db.system': 'sqlite' }, async (span) => {
        await Promise.resolve()
        expect(span.context.traceId).toBe(traceId)
        expect(span.context.parentSpanId).toBe(rootSpanId)
        expect(span.context.spanId).not.toBe(rootSpanId)
        expect(currentTraceContext()?.spanId).toBe(span.context.spanId)
        expect(currentTraceContext()?.traceState).toBe('stacks=1')
        return 'ok'
      })

      expect(childResult).toBe('ok')
      expect(currentTraceContext()?.spanId).toBe(rootSpanId)
    })

    expect(currentTraceContext()).toBeUndefined()
  })

  it('injects traceId and spanId into getLogContext and structured log records', async () => {
    const records: LogRecord[] = []
    const detach = registerTransport({
      name: 'trace-test-sink',
      log: record => records.push(record),
    })

    try {
      const traceId = generateTraceId()
      const spanId = generateSpanId()
      await runWithTraceContext({ traceId, spanId }, async () => {
        const ctx = getLogContext()
        expect(ctx?.traceId).toBe(traceId)
        expect(ctx?.spanId).toBe(spanId)
        expect(ctx?.trace_id).toBe(traceId)

        await log.info('hello traced world')
      })

      expect(records.length).toBeGreaterThanOrEqual(1)
      const rec = records.find(r => r.message.includes('hello traced world'))
      expect(rec?.context?.traceId).toBe(traceId)
      expect(rec?.context?.spanId).toBe(spanId)
    }
    finally {
      detach()
    }
  })
})

describe('Zero-dep batched OTLP/HTTP JSON exporter', () => {
  it('uses the default batch size when the configured value is NaN', async () => {
    let batches = 0
    configureTracing({
      endpoint: 'http://collector.test',
      maxBatchSize: Number.NaN,
      fetchFn: (async () => {
        batches++
        return new Response(null)
      }) as typeof fetch,
    })
    for (let i = 0; i < 64; i++)
      withSpan('sample', () => {})
    await Promise.resolve()
    expect(batches).toBe(1)
  })

  it('is disabled by default with zero export calls', async () => {
    expect(isTracingExporterEnabled()).toBe(false)
    const value = withSpan('noop.span', { foo: 'bar' }, () => 42)
    expect(value).toBe(42)
    await flushTraces()
  })

  it('batches spans, records exceptions, and exports valid OTLP/HTTP JSON on flushTraces()', async () => {
    const requests: Array<{ url: string, headers: Record<string, string>, body: any }> = []
    configureTracing({
      endpoint: 'http://collector.local:4318',
      serviceName: 'orders-api',
      headers: { Authorization: 'Bearer secret-otel-token' },
      maxBatchSize: 10,
      flushIntervalMs: 60_000,
      fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
        requests.push({
          url: String(url),
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: JSON.parse(String(init?.body ?? '{}')),
        })
        return new Response(null, { status: 200 })
      }) as typeof fetch,
    })

    expect(isTracingExporterEnabled()).toBe(true)

    const traceId = generateTraceId()
    await runWithTraceContext({ traceId, spanId: generateSpanId() }, async () => {
      await withSpan('checkout.charge', { 'kind': 'client', 'amount': 1999, 'currency': 'USD' }, async (span) => {
        span.setAttribute('payment.provider', 'stripe')
        span.addEvent('charge.authorized', { code: 'ok' })
      })

      await expect(
        withSpan('checkout.fail', async () => {
          throw new Error('card declined')
        }),
      ).rejects.toThrow('card declined')
    })

    expect(requests).toHaveLength(0) // buffered until batch full or flushTraces()
    await flushTraces()
    expect(requests).toHaveLength(1)

    const exported = requests[0]!
    expect(exported.url).toBe('http://collector.local:4318/v1/traces')
    expect(exported.headers['content-type']).toBe('application/json')
    expect(exported.headers.Authorization).toBe('Bearer secret-otel-token')

    const resourceSpan = exported.body.resourceSpans[0]
    expect(resourceSpan.resource.attributes).toEqual([
      { key: 'service.name', value: { stringValue: 'orders-api' } },
    ])
    const spans = resourceSpan.scopeSpans[0].spans
    expect(spans).toHaveLength(2)

    const okSpan = spans[0]
    expect(okSpan.traceId).toBe(traceId)
    expect(okSpan.name).toBe('checkout.charge')
    expect(okSpan.kind).toBe(3) // client
    expect(okSpan.status.code).toBe(1) // ok
    expect(okSpan.events[0].name).toBe('charge.authorized')

    const errSpan = spans[1]
    expect(errSpan.name).toBe('checkout.fail')
    expect(errSpan.status.code).toBe(2) // error
    expect(errSpan.status.message).toBe('card declined')
    expect(errSpan.events[0].name).toBe('exception')
  })

  it('builds OTLP payload directly via buildOtlpTracePayload', () => {
    const payload = buildOtlpTracePayload([
      {
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
        name: 'unit.op',
        kind: 'internal',
        startTimeUnixNano: '1000',
        endTimeUnixNano: '2000',
        attributes: { flag: true, count: 3, ratio: 1.5, tags: ['a', 'b'] },
        events: [],
        status: { code: 'ok' },
      },
    ], 'test-svc')

    const spans = (payload as any).resourceSpans[0].scopeSpans[0].spans
    expect(spans[0].attributes).toEqual([
      { key: 'flag', value: { boolValue: true } },
      { key: 'count', value: { intValue: '3' } },
      { key: 'ratio', value: { doubleValue: 1.5 } },
      { key: 'tags', value: { arrayValue: { values: [{ stringValue: 'a' }, { stringValue: 'b' }] } } },
    ])
  })
})

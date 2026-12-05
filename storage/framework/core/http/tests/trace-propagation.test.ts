import { afterEach, describe, expect, it } from 'bun:test'
import { formatTraceparent, generateSpanId, generateTraceId, runWithTraceContext } from '@stacksjs/logging/tracing'
import { Http } from '../src/index'

afterEach(() => {
  Http.restore()
})

describe('Outbound HTTP W3C Trace Context propagation', () => {
  it('injects traceparent and tracestate automatically when a trace context is active', async () => {
    Http.fake({ '*': Http.response({ ok: true }) })

    const traceId = generateTraceId()
    const spanId = generateSpanId()
    const expectedTraceparent = formatTraceparent({ traceId, spanId, sampled: true })

    await runWithTraceContext({ traceId, spanId, traceState: 'vendor=abc' }, async () => {
      await Http.get('https://api.example.com/orders')
    })

    const recorded = Http.recorded()
    expect(recorded).toHaveLength(1)
    const [req] = recorded[0]!
    expect(req.header('traceparent')).toBe(expectedTraceparent)
    expect(req.header('tracestate')).toBe('vendor=abc')
  })

  it('does not inject traceparent when no trace context is active', async () => {
    Http.fake({ '*': Http.response({ ok: true }) })

    await Http.get('https://api.example.com/health')

    const [req] = Http.recorded()[0]!
    expect(req.header('traceparent')).toBeNull()
    expect(req.header('tracestate')).toBeNull()
  })

  it('preserves caller-supplied traceparent header without overwriting it', async () => {
    Http.fake({ '*': Http.response({ ok: true }) })

    const customTraceparent = '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01'
    await runWithTraceContext({ traceId: generateTraceId(), spanId: generateSpanId() }, async () => {
      await Http.withHeaders({ Traceparent: customTraceparent }).get('https://api.example.com/custom')
    })

    const [req] = Http.recorded()[0]!
    expect(req.header('traceparent')).toBe(customTraceparent)
  })
})

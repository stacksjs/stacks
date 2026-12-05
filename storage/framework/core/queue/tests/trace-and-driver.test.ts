import { afterEach, describe, expect, it } from 'bun:test'
import { config, overrides } from '@stacksjs/config/runtime'
import { env } from '@stacksjs/env'
import {
  currentTraceContext,
  formatTraceparent,
  generateSpanId,
  generateTraceId,
  runWithTraceContext,
} from '@stacksjs/logging'
import { resolveQueueDriver } from '../src/driver'
import { createEnvelope, parseEnvelope, serializeEnvelope } from '../src/envelope'
import { clearInlineJobs, registerInlineJob } from '../src/inline-registry'
import { getMemoryQueue, resetMemoryQueues } from '../src/drivers/memory'
import { processNextMemoryJob } from '../src/worker'

const originalEnvDriver = env.QUEUE_DRIVER
const originalEnvAppEnv = env.APP_ENV
const originalQueueOverride = (overrides as Record<string, unknown>).queue

afterEach(() => {
  ;(env as Record<string, unknown>).QUEUE_DRIVER = originalEnvDriver
  ;(env as Record<string, unknown>).APP_ENV = originalEnvAppEnv
  if (originalQueueOverride === undefined)
    delete (overrides as Record<string, unknown>).queue
  else
    (overrides as Record<string, unknown>).queue = originalQueueOverride
  clearInlineJobs()
  resetMemoryQueues()
})

describe('Queue W3C traceparent propagation', () => {
  it('captures active traceparent and tracestate onto dispatched job envelopes and parses them back', () => {
    const traceId = generateTraceId()
    const spanId = generateSpanId()
    const expected = formatTraceparent({ traceId, spanId, sampled: true })

    const envelope = runWithTraceContext({ traceId, spanId, traceState: 'stacks=queue' }, () =>
      createEnvelope('SendReceipt', { orderId: 42 }),
    )

    expect(envelope.traceparent).toBe(expected)
    expect(envelope.tracestate).toBe('stacks=queue')

    const parsed = parseEnvelope(serializeEnvelope(envelope))
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.envelope.traceparent).toBe(expected)
      expect(parsed.envelope.tracestate).toBe('stacks=queue')
    }
  })

  it('restores a child span context inside worker.ts job execution', async () => {
    const traceId = generateTraceId()
    const parentSpanId = generateSpanId()
    let observedTraceId: string | undefined
    let observedParentSpanId: string | undefined
    let observedSpanId: string | undefined
    let observedTraceState: string | undefined

    registerInlineJob('TraceWorkerJob', {
      handle: async () => {
        const active = currentTraceContext()
        observedTraceId = active?.traceId
        observedParentSpanId = active?.parentSpanId
        observedSpanId = active?.spanId
        observedTraceState = active?.traceState
      },
    })

    const envelope = runWithTraceContext(
      { traceId, spanId: parentSpanId, traceState: 'tenant=acme' },
      () => createEnvelope('TraceWorkerJob', { ok: true }),
    )

    getMemoryQueue('trace-test').push(serializeEnvelope(envelope))
    const processed = await processNextMemoryJob('trace-test')

    expect(processed).toBe(true)
    expect(observedTraceId).toBe(traceId)
    expect(observedParentSpanId).toBe(parentSpanId)
    expect(observedSpanId).toBeDefined()
    expect(observedSpanId).not.toBe(parentSpanId)
    expect(observedTraceState).toBe('tenant=acme')
  })
})

describe('resolveQueueDriver config.queue.default fallback', () => {
  it('consults config.queue.default when env.QUEUE_DRIVER is unset', () => {
    ;(env as Record<string, unknown>).QUEUE_DRIVER = ''
    ;(env as Record<string, unknown>).APP_ENV = 'development'
    ;(config as Record<string, unknown>).queue = { default: 'redis' }

    expect(resolveQueueDriver()).toBe('redis')
  })

  it('prefers env.QUEUE_DRIVER over config.queue.default when set', () => {
    ;(env as Record<string, unknown>).QUEUE_DRIVER = 'sqs'
    ;(env as Record<string, unknown>).APP_ENV = 'production'
    ;(config as Record<string, unknown>).queue = { default: 'redis' }

    expect(resolveQueueDriver()).toBe('sqs')
  })

  it('keeps explicit driver argument and production durability rules intact', () => {
    expect(resolveQueueDriver('', 'production')).toBe('database')
    expect(resolveQueueDriver('', 'test')).toBe('sync')
    expect(() => resolveQueueDriver('sync', 'production')).toThrow('durable')
  })
})

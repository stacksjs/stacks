import { describe, expect, test } from 'bun:test'
import {
  assertEnvelopeSerializable,
  captureProcessLeaseOwner,
  createEnvelope,
  JOB_ENVELOPE_VERSION,
  parseEnvelope,
  processLeaseOwnerStatus,
  serializeEnvelope,
} from '../src'

describe('@stacksjs/queue process-owner & envelope edge cases', () => {
  test('captureProcessLeaseOwner fails closed on non-Linux hosts and rejects non-positive PIDs', () => {
    expect(captureProcessLeaseOwner(0)).toBeUndefined()
    expect(captureProcessLeaseOwner(-1)).toBeUndefined()
    expect(captureProcessLeaseOwner(Number.NaN)).toBeUndefined()
    expect(captureProcessLeaseOwner(1.5)).toBeUndefined()

    const owner = captureProcessLeaseOwner()
    if (process.platform === 'linux') {
      expect(owner?.pid).toBe(process.pid)
      expect(processLeaseOwnerStatus(owner)).toBe('alive')
    }
    else {
      expect(owner).toBeUndefined()
    }
  })

  test('processLeaseOwnerStatus returns unknown for malformed, zero, negative, or non-matching owners', () => {
    const bogusOwners: readonly unknown[] = [
      null,
      undefined,
      'not-an-object',
      42,
      { pid: 0, host: 'h', boot: 'b', namespace: 'pid:[1]', birth: '123' },
      { pid: -1, host: 'h', boot: 'b', namespace: 'pid:[1]', birth: '123' },
      { pid: Number.NaN, host: 'h', boot: 'b', namespace: 'pid:[1]', birth: '123' },
      { pid: 100, host: 'h', boot: 'b', namespace: 'bad-ns', birth: '123' },
      { pid: 100, host: 'h', boot: 'b', namespace: 'pid:[1]', birth: 'not-digits' },
    ]
    for (const bad of bogusOwners) {
      expect(processLeaseOwnerStatus(bad)).toBe('unknown')
    }
  })

  test('serializeEnvelope and assertEnvelopeSerializable diagnose BigInt and circular payloads clearly', () => {
    const ok = createEnvelope('SendReceipt', { orderId: 'ord_1', amount: 1999 }, { queue: 'mail', tries: 3 }, 'trace-1', { actorId: 7 })
    expect(ok.envelopeVersion).toBe(JOB_ENVELOPE_VERSION)
    expect(() => assertEnvelopeSerializable(ok)).not.toThrow()

    const wire = serializeEnvelope(ok)
    const parsed = parseEnvelope(wire)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.envelope.jobName).toBe('SendReceipt')
      expect(parsed.envelope.traceId).toBe('trace-1')
    }

    const withBigInt = createEnvelope('SyncLedger', { id: 9007199254740993n })
    expect(() => serializeEnvelope(withBigInt)).toThrow(/BigInt/)

    const circular: Record<string, unknown> = { id: 1 }
    circular.self = circular
    const withCircular = createEnvelope('LoopJob', circular)
    expect(() => serializeEnvelope(withCircular)).toThrow(/circular/i)
  })

  test('parseEnvelope rejects future versions, JSON primitives/null/arrays, empty jobName, and malformed JSON', () => {
    const future = JSON.stringify({
      jobName: 'FutureJob',
      payload: {},
      envelopeVersion: JOB_ENVELOPE_VERSION + 99,
      dispatchedAt: new Date().toISOString(),
    })
    const parsedFuture = parseEnvelope(future)
    expect(parsedFuture.ok).toBe(false)
    if (!parsedFuture.ok)
      expect(parsedFuture.reason).toBe('unknown-version')

    for (const bad of ['not-json-{', '', 'null', '42', '"str"', '[]', [], null, undefined, 123]) {
      const res = parseEnvelope(bad)
      expect(res.ok).toBe(false)
      if (!res.ok)
        expect(res.reason).toBe('malformed')
    }

    const emptyName = parseEnvelope({ envelopeVersion: JOB_ENVELOPE_VERSION, jobName: '   ', payload: {} })
    expect(emptyName.ok).toBe(false)
    if (!emptyName.ok)
      expect(emptyName.reason).toBe('missing-job-name')
  })
})

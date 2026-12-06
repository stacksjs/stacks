import { afterEach, describe, expect, it } from 'bun:test'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createBroadcastHub, stopServer } from '../src/server-instance'
import { createBroadcastResponse } from '../src/stream'
import { emit } from '../src/emit'

afterEach(() => stopServer())
describe('native authenticated broadcast streams', () => {
  it('uses the same broadcast engine, isolates channels and cancels its subscription', async () => {
    createBroadcastHub()
    const response = await createBroadcastResponse({ channels: ['private-user.1'], authorize: () => true })
    const reader = response.body!.getReader()
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    await reader.read()
    emit('private-user.2', 'message', { other: true })
    emit('private-user.1', 'message', { id: 3 })
    const frame = new TextDecoder().decode((await reader.read()).value)
    expect(frame).toContain('"id":3')
    expect(frame).not.toContain('other')
    await reader.cancel()
    expect(() => emit('private-user.1', 'message', {})).not.toThrow()
  })
  it('denies a subscription and closes an existing stream when authorization is revoked', async () => {
    createBroadcastHub()
    expect((await createBroadcastResponse({ channels: ['private-user.1'], authorize: () => false })).status).toBe(401)
    let allowed = true
    const response = await createBroadcastResponse({ channels: ['private-user.1'], authorize: () => allowed })
    const reader = response.body!.getReader()
    await reader.read()
    allowed = false
    emit('private-user.1', 'message', { secret: true })
    expect((await reader.read()).done).toBe(true)
  })
  it('keeps subscriber authorization in its own async context when another request broadcasts', async () => {
    createBroadcastHub()
    const identity = new AsyncLocalStorage<string>()
    const allowed = new Map([['reader-a', true], ['reader-b', true]])
    const authorize = async () => {
      await Promise.resolve()
      return allowed.get(identity.getStore() ?? '') === true
    }
    const first = await identity.run('reader-a', () => createBroadcastResponse({ channels: ['private-shared'], authorize }))
    const second = await identity.run('reader-b', () => createBroadcastResponse({ channels: ['private-shared'], authorize }))
    const firstReader = first.body!.getReader(), secondReader = second.body!.getReader()
    try {
      await Promise.all([firstReader.read(), secondReader.read()])
      allowed.set('reader-a', false)
      identity.run('reader-b', () => {
        emit('private-shared', 'changed', { privateValue: 'authorized-b-only' })
        expect(identity.getStore()).toBe('reader-b')
      })
      const [denied, accepted] = await Promise.all([firstReader.read(), secondReader.read()])
      expect(denied.done).toBe(true)
      expect(accepted.done).toBe(false)
      expect(new TextDecoder().decode(accepted.value)).toContain('authorized-b-only')
    }
    finally { await Promise.all([firstReader.cancel(), secondReader.cancel()]) }
  })
  it('preserves the authorizer method receiver while binding its async context', async () => {
    createBroadcastHub()
    const response = await createBroadcastResponse({
      channels: ['private-method'],
      authorize() { return this.channels.includes('private-method') },
    })
    const reader = response.body!.getReader()
    try {
      await reader.read()
      emit('private-method', 'changed', { methodAllowed: true })
      expect(new TextDecoder().decode((await reader.read()).value)).toContain('methodAllowed')
    }
    finally { await reader.cancel() }
  })
  it('cleans up on abort and bounds a slow subscriber', async () => {
    createBroadcastHub()
    const abort = new AbortController()
    const response = await createBroadcastResponse({ channels: ['private-user.1'], authorize: () => true, signal: abort.signal })
    const reader = response.body!.getReader()
    await reader.read(); abort.abort()
    expect((await reader.read()).done).toBe(true)
    const slow = await createBroadcastResponse({ channels: ['private-user.1'], authorize: () => true, maxPending: 2 })
    for (let i = 0; i < 5; i++) emit('private-user.1', 'message', { i })
    const slowReader = slow.body!.getReader()
    await slowReader.read()
    expect((await slowReader.read()).done).toBe(true)
  })

  it('dispatches per channel without invoking unrelated subscribers and skips per-heartbeat authorize calls', async () => {
    createBroadcastHub()
    let otherChecks = 0
    let targetChecks = 0
    const other = await createBroadcastResponse({
      channels: ['private-other'],
      heartbeatMs: 10,
      authorize: () => { otherChecks++; return true },
    })
    const target = await createBroadcastResponse({
      channels: ['private-target'],
      heartbeatMs: 10,
      authorize: () => { targetChecks++; return true },
    })
    const otherReader = other.body!.getReader()
    const targetReader = target.body!.getReader()
    try {
      await Promise.all([otherReader.read(), targetReader.read()])
      expect(otherChecks).toBe(1)
      expect(targetChecks).toBe(1)

      emit('private-target', 'ping', { ok: true })
      const frame = new TextDecoder().decode((await targetReader.read()).value)
      expect(frame).toContain('"ok":true')
      expect(targetChecks).toBe(2)
      expect(otherChecks).toBe(1)

      const hb = new TextDecoder().decode((await otherReader.read()).value)
      expect(hb).toBe(': heartbeat\n\n')
      expect(otherChecks).toBe(1)
    }
    finally {
      await Promise.all([otherReader.cancel(), targetReader.cancel()])
    }
  })
})

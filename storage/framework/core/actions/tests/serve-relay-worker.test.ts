import { afterAll, describe, expect, it } from 'bun:test'
import process from 'node:process'
import { installServeRelayWorker } from '../src/helpers/serve-relay-worker'

const listeners = process.listeners('message')
afterAll(() => {
  for (const listener of process.listeners('message')) {
    if (!listeners.includes(listener))
      process.off('message', listener)
  }
})

describe('the peers a relay names', () => {
  it('are asked of one source for each server, however many requests register it', () => {
    const relay = installServeRelayWorker(() => {})
    const server = { requestIP: () => ({ address: '203.0.113.7', port: 4000 }) }
    const source = relay.wrap(server)!
    expect(source.requestIP(new Request('http://localhost/'))).toEqual({ address: '203.0.113.7', port: 4000 })
    expect(relay.wrap(server)).toBe(source)
    expect(relay.wrap({ ...server })).not.toBe(source)
    expect(relay.wrap(undefined)).toBeUndefined()
  })

  it('are the visitors, not the relay', () => {
    const relay = installServeRelayWorker(() => {})
    process.emit('message', { type: 'stacks:serve-peer', source: 4001, id: 1, address: '203.0.113.9', port: 5000 } as any, undefined as any)
    expect(relay.wrap({ requestIP: () => ({ address: '127.0.0.1', port: 4001 }) })!.requestIP(new Request('http://localhost/'))).toEqual({ address: '203.0.113.9', port: 5000 })
  })
})

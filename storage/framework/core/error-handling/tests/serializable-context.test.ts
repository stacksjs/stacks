import { describe, expect, it } from 'bun:test'
import { serializableContext } from '../src/handler'

describe('serializableContext', () => {
  it('keeps an object reached twice through different keys', () => {
    const address = { city: 'Berlin' }
    expect(serializableContext({ billing: address, shipping: address, list: [address, address] })).toEqual({
      billing: { city: 'Berlin' },
      shipping: { city: 'Berlin' },
      list: [{ city: 'Berlin' }, { city: 'Berlin' }],
    })
  })

  it('still marks a real cycle, including an error whose cause is itself', () => {
    const loop: Record<string, unknown> = { tag: 'loop' }
    loop.self = loop
    expect(serializableContext(loop)).toEqual({ tag: 'loop', self: '[circular]' })

    const err = new Error('boom')
    err.cause = err
    expect(serializableContext({ err })).toMatchObject({ err: { message: 'boom', cause: '[circular]' } })
  })
})

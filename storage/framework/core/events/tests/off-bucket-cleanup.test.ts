import { describe, expect, test } from 'bun:test'
import { createEmitter } from '../src/index'

describe('createEmitter.off bucket cleanup (memory leak fix)', () => {
  test('off(type) without handler deletes the event key from emitter.all', () => {
    const emitter = createEmitter<{ ping: number, pong: number }>()
    emitter.on('ping', () => {})
    emitter.on('ping', () => {})
    emitter.on('pong', () => {})

    expect(emitter.all.has('ping')).toBe(true)
    emitter.off('ping')
    expect(emitter.all.has('ping')).toBe(false)
    expect(emitter.listenerCount('ping')).toBe(0)
    expect(emitter.all.has('pong')).toBe(true)
  })

  test('off(type, handler) deletes the event key once the last handler is removed', () => {
    const emitter = createEmitter<{ evt: string }>()
    const h1 = () => {}
    const h2 = () => {}
    emitter.on('evt', h1)
    emitter.on('evt', h2)

    emitter.off('evt', h1)
    expect(emitter.all.has('evt')).toBe(true)
    expect(emitter.listenerCount('evt')).toBe(1)

    emitter.off('evt', h2)
    expect(emitter.all.has('evt')).toBe(false)
    expect(emitter.all.size).toBe(0)
  })

  test('once() auto-removal also deletes the empty bucket from emitter.all', () => {
    const emitter = createEmitter<{ temp: number }>()
    let seen = 0
    emitter.once('temp', (n) => { seen = n })
    expect(emitter.all.has('temp')).toBe(true)

    emitter.emit('temp', 42)
    expect(seen).toBe(42)
    expect(emitter.all.has('temp')).toBe(false)
    expect(emitter.all.size).toBe(0)
  })

  test('ephemeral event types do not leave behind empty buckets', () => {
    const emitter = createEmitter<Record<string, number>>()
    for (let i = 0; i < 2000; i++) {
      const key = `ephemeral:${i}`
      const fn = () => {}
      emitter.on(key, fn)
      emitter.off(key, fn)
    }
    expect(emitter.all.size).toBe(0)
  })
})

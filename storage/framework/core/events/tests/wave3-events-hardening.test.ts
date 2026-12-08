import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEmitter, discoverListeners } from '../src'

describe('Wave 3 events hardening', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('does not swallow synchronous veto hooks under wildcard defer() (#117)', async () => {
    const bus = createEmitter<Record<string, any>>()
    const createdSeen: unknown[] = []
    bus.on('user:creating', () => false)
    bus.on('user:created', payload => createdSeen.push(payload))

    let vetoOutcomes: unknown
    await bus.defer(async () => {
      vetoOutcomes = bus.emitAndCollectInPlace('user:creating', { id: 1 })
      bus.emit('user:created', { id: 1 })
      // Post-action event is still deferred until defer() finishes
      expect(createdSeen).toEqual([])
    })

    expect(vetoOutcomes).toEqual([{ ok: true, value: false }])
    expect(createdSeen).toEqual([{ id: 1 }])
  })

  it('maintains patternKeys index and warns when maxListeners is exceeded (#117)', () => {
    const bus = createEmitter<Record<string, any>>()
    const hits: string[] = []
    bus.on('order:*', (type: string) => hits.push(type))
    bus.emit('order:paid', { id: 1 })
    expect(hits).toEqual(['order:paid'])

    bus.off('order:*')
    bus.emit('order:paid', { id: 2 })
    expect(hits).toEqual(['order:paid'])

    // maxListeners guard
    bus.setMaxListeners?.(2)
    expect(bus.getMaxListeners?.()).toBe(2)
    const warnings: unknown[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => warnings.push(args)
    try {
      bus.on('leak:test', () => {})
      bus.on('leak:test', () => {})
      bus.on('leak:test', () => {})
    }
    finally {
      console.warn = origWarn
    }
    expect(warnings.length).toBe(1)
  })

  it('handles symlink directory cycles in discoverListeners without stack overflow (#118)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'events-symlink-cycle-'))
    tempDirs.push(dir)

    writeFileSync(
      join(dir, 'ValidListener.ts'),
      `export default { listensTo: 'cycle:test', handle: () => {} }\n`,
    )
    symlinkSync(dir, join(dir, 'loop-link'))

    const count = await discoverListeners({ dir, log: { warn: () => {}, error: () => {}, info: () => {} } })
    expect(count).toBe(1)
  })
})

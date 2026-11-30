import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalStorageAdapter } from '../src/adapters/local'
import { InMemoryStorageAdapter } from '../src/adapters/memory'

describe('@stacksjs/storage edge cases', () => {
  let tempRoot: string | undefined

  afterEach(() => {
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true })
      tempRoot = undefined
    }
  })

  test('blocks traversal, null bytes, and escaping paths on LocalStorageAdapter', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'stacks-storage-edge-'))
    const adapter = new LocalStorageAdapter({ root: tempRoot })

    const escapingPaths = [
      '../outside.txt',
      'a/../../outside.txt',
      'a/b/../../../etc/passwd',
      'file\0.txt',
      'sub/\0evil.txt',
    ]

    for (const badPath of escapingPaths) {
      let threw = false
      try {
        await adapter.write(badPath, 'pwned')
      }
      catch {
        threw = true
      }
      expect(threw).toBe(true)
    }
  })

  test('preserves 0-byte files and full 0..255 binary payloads losslessly across local and memory adapters', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'stacks-storage-bin-'))
    const adapters = [
      new LocalStorageAdapter({ root: tempRoot }),
      new InMemoryStorageAdapter(),
    ] as const

    const allBytes = new Uint8Array(256)
    for (let i = 0; i < 256; i++)
      allBytes[i] = i

    for (const adapter of adapters) {
      await adapter.write('empty.bin', new Uint8Array(0))
      expect(await adapter.fileExists('empty.bin')).toBe(true)
      expect(await adapter.fileSize('empty.bin')).toBe(0)
      expect((await adapter.readToUint8Array('empty.bin')).byteLength).toBe(0)

      await adapter.write('dir/all-bytes.bin', allBytes)
      const readBack = await adapter.readToUint8Array('dir/all-bytes.bin')
      expect(readBack).toEqual(allBytes)

      await adapter.write('unicode/café 🚀 file.txt', 'hello unicode')
      expect(await adapter.readToString('unicode/café 🚀 file.txt')).toBe('hello unicode')
    }
  })

  test('copy/move onto self preserves file content without deleting or corrupting it', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'stacks-storage-self-'))
    const adapters = [
      new LocalStorageAdapter({ root: tempRoot }),
      new InMemoryStorageAdapter(),
    ] as const

    for (const adapter of adapters) {
      await adapter.write('same.txt', 'important-data')
      await adapter.copyFile('same.txt', 'same.txt')
      expect(await adapter.readToString('same.txt')).toBe('important-data')
      await adapter.moveFile('same.txt', 'same.txt')
      expect(await adapter.readToString('same.txt')).toBe('important-data')
    }
  })
})

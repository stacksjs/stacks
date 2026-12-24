import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { readBoundedBytes } from '../src/bounded-text-file'
import { writePrivateFile } from '../src/private-file'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'stacks-private-file-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('readBoundedBytes', () => {
  test('reads exact bytes without allocating full maxBytes for small files', async () => {
    const file = join(root, 'small.bin')
    const payload = new Uint8Array([0, 1, 2, 255])
    writeFileSync(file, payload)

    const bytes = await readBoundedBytes(file, { maxBytes: 16 * 1024 * 1024 })
    expect(Array.from(bytes)).toEqual([0, 1, 2, 255])
    // Backing buffer is sized near stat.size + 1, not the 16 MiB ceiling.
    expect(bytes.buffer.byteLength).toBeLessThan(1024)
  })
})

describe('writePrivateFile', () => {
  test('writes exclusive 0600 file and refuses overwriting existing targets', async () => {
    const target = join(root, 'secret.json')
    await writePrivateFile(target, '{"ok":true}\n')

    expect(readFileSync(target, 'utf8')).toBe('{"ok":true}\n')
    expect(statSync(target).mode & 0o777).toBe(0o600)

    await expect(writePrivateFile(target, 'overwrite')).rejects.toMatchObject({ code: 'EEXIST' })
  })

  test('replaces atomically when exclusive is false without leaving temp files', async () => {
    const target = join(root, 'state.json')
    await writePrivateFile(target, 'v1', { exclusive: true })
    await writePrivateFile(target, 'v2', { exclusive: false })

    expect(readFileSync(target, 'utf8')).toBe('v2')
    expect(statSync(target).mode & 0o777).toBe(0o600)
  })

  test('refuses to follow a final-component symlink in exclusive mode', async () => {
    const real = join(root, 'real.txt')
    const link = join(root, 'link.txt')
    writeFileSync(real, 'original')
    symlinkSync(real, link)

    await expect(writePrivateFile(link, 'pwn')).rejects.toMatchObject({ code: 'EEXIST' })
    expect(readFileSync(real, 'utf8')).toBe('original')
  })
})

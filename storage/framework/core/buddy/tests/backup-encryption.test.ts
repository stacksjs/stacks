/**
 * Client-side encryption of database dumps (stacksjs/stacks#3617): a dump is
 * ciphertext on disk, decrypts to exactly what went in at every size around a
 * frame boundary, and a changed, cut, extended or reordered file fails where
 * the change is instead of decrypting to something else.
 */
import { afterAll, describe, expect, it } from 'bun:test'
import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BACKUP_FRAME_BYTES,
  BackupEncryptor,
  backupKeyId,
  decryptedChunks,
  decryptFile,
  encryptFile,
  generateBackupKey,
  isEncryptedBackup,
  parseBackupKey,
  resolveBackupKey,
} from '../src/backup-encryption'

const directory = mkdtempSync(join(tmpdir(), 'stacks-backup-encryption-'))
afterAll(() => rmSync(directory, { recursive: true, force: true }))

const key = parseBackupKey(generateBackupKey())
const HEADER = 23
const FRAME_OVERHEAD = 5 + 16

let n = 0
function file(bytes: Uint8Array): string {
  const path = join(directory, `plain-${++n}`)
  writeFileSync(path, bytes)
  return path
}

async function encrypted(bytes: Uint8Array): Promise<string> {
  const target = join(directory, `dump-${++n}.sql.gz.enc`)
  await encryptFile(file(bytes), target, key)
  return target
}

async function decrypt(source: string, with_ = key): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of decryptedChunks(source, with_)) chunks.push(chunk)
  return Buffer.concat(chunks)
}

describe('backup keys', () => {
  it('reads a base64 key of 32 bytes, and names it without revealing it', () => {
    const written = generateBackupKey()
    expect(written).toMatch(/^base64:[A-Za-z0-9+/]{43}=$/)
    const parsed = parseBackupKey(written)
    expect(parsed.key.length).toBe(32)
    expect(parsed.id).toMatch(/^[0-9a-f]{16}$/)
    expect(parsed.id).toBe(backupKeyId(parsed.key))
    expect(parsed.id).not.toBe(parseBackupKey(generateBackupKey()).id)

    for (const bad of ['', 'base64:', `base64:${Buffer.alloc(16).toString('base64')}`, Buffer.alloc(32).toString('base64'), 'base64:not base64!!'])
      expect(() => parseBackupKey(bad)).toThrow('DB_BACKUP_KEY must be `base64:` followed by 32 random bytes')
  })

  it('takes DB_BACKUP_KEY over backups.key, and nothing when neither is set', () => {
    const fromEnv = generateBackupKey()
    const fromConfig = generateBackupKey()
    expect(resolveBackupKey({ backups: { key: fromConfig } }, { DB_BACKUP_KEY: fromEnv })!.id).toBe(parseBackupKey(fromEnv).id)
    expect(resolveBackupKey({ backups: { key: fromConfig } }, {})!.id).toBe(parseBackupKey(fromConfig).id)
    expect(resolveBackupKey({}, { DB_BACKUP_KEY: '  ' })).toBeNull()
    expect(resolveBackupKey(undefined, {})).toBeNull()
    expect(() => resolveBackupKey({ backups: { key: 'hunter2' } }, {})).toThrow('backups.key must be')
  })

  it('tells an encrypted dump by its name', () => {
    expect(isEncryptedBackup('2030-01-01T00-00-00-000.postgres.sql.gz.enc')).toBe(true)
    expect(isEncryptedBackup('2030-01-01T00-00-00-000.postgres.sql.gz')).toBe(false)
  })
})

describe('encrypted dumps', () => {
  it('round-trip at every size around a frame boundary', async () => {
    for (const size of [0, 1, BACKUP_FRAME_BYTES - 1, BACKUP_FRAME_BYTES, BACKUP_FRAME_BYTES + 1, 3 * BACKUP_FRAME_BYTES, 1024 * 1024 + 123]) {
      const plain = randomBytes(size)
      const target = await encrypted(plain)
      const frames = Math.max(1, Math.ceil(size / BACKUP_FRAME_BYTES))
      expect(readFileSync(target).length).toBe(HEADER + size + frames * FRAME_OVERHEAD)
      expect((await decrypt(target)).equals(plain)).toBe(true)
    }
  })

  it('are ciphertext on disk', async () => {
    const plain = Buffer.from(`INSERT INTO users (email) VALUES ('ada@example.com');\n`.repeat(4000))
    const target = await encrypted(plain)
    const stored = readFileSync(target)
    expect(stored.subarray(0, 8).toString('latin1')).toBe('STKBKUP1')
    expect(stored.includes(Buffer.from('ada@example.com'))).toBe(false)
    expect(stored.includes(Buffer.from('INSERT INTO'))).toBe(false)
  })

  it('match whatever way the plaintext arrived', async () => {
    const plain = randomBytes(5 * BACKUP_FRAME_BYTES + 77)
    const encryptor = new BackupEncryptor(key)
    const parts = [encryptor.header()]
    // Uneven pieces, and a buffer reused between them, as a reader hands them over.
    const reused = Buffer.alloc(40_000)
    for (let offset = 0; offset < plain.length; offset += reused.length) {
      const piece = plain.subarray(offset, offset + reused.length)
      piece.copy(reused)
      parts.push(encryptor.write(reused.subarray(0, piece.length)))
    }
    parts.push(encryptor.end())
    const target = join(directory, 'streamed.enc')
    writeFileSync(target, Buffer.concat(parts))
    expect((await decrypt(target)).equals(plain)).toBe(true)
    expect(() => encryptor.end()).toThrow('already ended')
  })

  it('fail at the frame that was changed, cut, moved or added to', async () => {
    const plain = randomBytes(3 * BACKUP_FRAME_BYTES + 10)
    const target = await encrypted(plain)
    const stored = readFileSync(target)
    const frame = (index: number) => HEADER + index * (BACKUP_FRAME_BYTES + FRAME_OVERHEAD)
    const variant = async (bytes: Buffer) => {
      const path = join(directory, `variant-${++n}.enc`)
      writeFileSync(path, bytes)
      return await decrypt(path).then(() => 'decrypted', (error: Error) => error.message.replace(path, 'FILE'))
    }

    const flipped = Buffer.from(stored)
    flipped[frame(1) + 5 + 100] = flipped[frame(1) + 5 + 100]! ^ 1
    expect(await variant(flipped)).toBe('FILE: frame 2 does not authenticate, so the file was changed or is corrupt.')

    expect(await variant(stored.subarray(0, frame(3)))).toBe('FILE ends before its last frame, so it was cut short.')
    expect(await variant(stored.subarray(0, stored.length - 3))).toBe('FILE ends before its last frame, so it was cut short.')
    expect(await variant(Buffer.concat([stored, Buffer.from([0])]))).toBe('FILE goes on after its last frame, so the file was changed.')

    const swapped = Buffer.concat([stored.subarray(0, HEADER), stored.subarray(frame(1), frame(2)), stored.subarray(frame(0), frame(1)), stored.subarray(frame(2))])
    expect(await variant(swapped)).toBe('FILE: frame 1 does not authenticate, so the file was changed or is corrupt.')

    // A middle frame marked as the last, with everything after it dropped.
    const marked = Buffer.from(stored.subarray(0, frame(2)))
    marked[frame(1)] = 1
    expect(await variant(marked)).toBe('FILE: frame 2 does not authenticate, so the file was changed or is corrupt.')

    // The header is bound to every frame.
    const prefix = Buffer.from(stored)
    prefix[HEADER - 1] = prefix[HEADER - 1]! ^ 1
    expect(await variant(prefix)).toBe('FILE: frame 1 does not authenticate, so the file was changed or is corrupt.')
  })

  it('name the key they need, and refuse anything that is not one', async () => {
    const target = await encrypted(Buffer.from('select 1;'))
    const other = parseBackupKey(generateBackupKey())
    await expect(decrypt(target, other)).rejects.toThrow(`was encrypted with another backup key (id ${key.id}); this key's id is ${other.id}.`)
    await expect(decrypt(file(Buffer.from('-- a plain dump\n')))).rejects.toThrow('is not an encrypted Stacks backup.')
  })

  it('decryptFile leaves nothing behind when it fails', async () => {
    const target = await encrypted(randomBytes(2 * BACKUP_FRAME_BYTES))
    const out = join(directory, 'restored.sql.gz')
    await decryptFile(target, out, key)
    expect(readFileSync(out).length).toBe(2 * BACKUP_FRAME_BYTES)

    const cut = join(directory, 'cut.enc')
    writeFileSync(cut, readFileSync(target).subarray(0, HEADER + BACKUP_FRAME_BYTES + FRAME_OVERHEAD))
    const failed = join(directory, 'failed.sql.gz')
    await expect(decryptFile(cut, failed, key)).rejects.toThrow('cut short')
    expect(existsSync(failed)).toBe(false)
  })
})

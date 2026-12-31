/**
 * Encrypting database dumps on this machine, before they are written to disk
 * or copied offsite (stacksjs/stacks#3617).
 *
 * A dump is the whole database, so a copy in a bucket is as sensitive as the
 * database itself. Bucket encryption protects the disks the provider runs, not
 * the bucket's readers. With a backup key, a dump is ciphertext from the moment
 * it is written: whoever can read the bucket, or the backups directory, without
 * the key has nothing.
 *
 * ## Format
 *
 * AES-256-GCM in the STREAM construction (Hoang, Reyhanitabar, Rogaway and
 * Vizar, 2015), so a dump of any size is encrypted and decrypted a frame at a
 * time with flat memory, and a frame that is changed, dropped, reordered or cut
 * off fails:
 *
 *     header  "STKBKUP1" (8) | key id (8) | nonce prefix (7, random)
 *     frame   last flag (1) | ciphertext length (4, big-endian) | ciphertext | tag (16)
 *
 * Each frame's nonce is the prefix, the frame's index (4 bytes, big-endian)
 * and its last flag, and the header is its additional data. A file must end
 * with exactly one last frame: anything after it, or an end without it, is an
 * error. The key id names the key a dump was made with, so a restore with
 * another key says so instead of reporting a corrupt file.
 */
import { Buffer } from 'node:buffer'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

const MAGIC = Buffer.from('STKBKUP1', 'latin1')
const KEY_ID_BYTES = 8
const PREFIX_BYTES = 7
const HEADER_BYTES = MAGIC.length + KEY_ID_BYTES + PREFIX_BYTES
const FRAME_HEAD_BYTES = 5
const TAG_BYTES = 16

/** The most plaintext one frame carries. */
export const BACKUP_FRAME_BYTES: number = 64 * 1024

/** What an encrypted dump's name ends with. */
export const ENCRYPTED_BACKUP_SUFFIX = '.enc'

export interface BackupKey {
  key: Buffer
  /** Names the key without revealing it: 16 hex characters. */
  id: string
}

/** The id stored in a dump's header, from the key itself. */
export function backupKeyId(key: Uint8Array): string {
  return createHash('sha256').update('stacks:backup-key:v1').update(key).digest().subarray(0, KEY_ID_BYTES).toString('hex')
}

/** Read a key written as `base64:` and 32 bytes, the way `APP_KEY` is written. */
export function parseBackupKey(value: string, name = 'DB_BACKUP_KEY'): BackupKey {
  const trimmed = value.trim()
  const key = trimmed.startsWith('base64:') ? Buffer.from(trimmed.slice('base64:'.length), 'base64') : Buffer.alloc(0)
  if (key.length !== 32 || !/^base64:[A-Za-z0-9+/]+={0,2}$/.test(trimmed))
    throw new Error(`${name} must be \`base64:\` followed by 32 random bytes in base64. Make one with \`buddy db:backup-key\`.`)

  return { key, id: backupKeyId(key) }
}

/** A new random key, written the way {@link parseBackupKey} reads it. */
export function generateBackupKey(): string {
  return `base64:${randomBytes(32).toString('base64')}`
}

/**
 * The backup key: `DB_BACKUP_KEY`, then `database.backups.key`. Null when
 * neither is set, which leaves dumps unencrypted unless a compliance profile
 * requires them to be.
 */
export function resolveBackupKey(databaseConfig: unknown, env: Record<string, string | undefined> = {}): BackupKey | null {
  const configured = (databaseConfig as { backups?: { key?: unknown } } | null | undefined)?.backups?.key
  const fromEnv = env.DB_BACKUP_KEY?.trim()
  if (fromEnv) return parseBackupKey(fromEnv, 'DB_BACKUP_KEY')
  if (typeof configured === 'string' && configured.trim()) return parseBackupKey(configured, 'backups.key')

  return null
}

/** Is this dump encrypted, so it needs the backup key to restore? */
export function isEncryptedBackup(name: string): boolean {
  return name.endsWith(ENCRYPTED_BACKUP_SUFFIX)
}

function frameNonce(prefix: Uint8Array, index: number, last: boolean): Buffer {
  const nonce = Buffer.alloc(12)
  nonce.set(prefix, 0)
  nonce.writeUInt32BE(index, PREFIX_BYTES)
  nonce[11] = last ? 1 : 0
  return nonce
}

/**
 * Turns plaintext into frames as it arrives. `header()` first, then whatever
 * `write()` returns, then `end()`, which is the last frame and is always
 * written, so an empty dump is still a complete file.
 */
export class BackupEncryptor {
  private readonly prefix = randomBytes(PREFIX_BYTES)
  private readonly head: Buffer
  private pending: Buffer[] = []
  private pendingBytes = 0
  private index = 0
  private ended = false

  constructor(private readonly backupKey: BackupKey) {
    this.head = Buffer.concat([MAGIC, Buffer.from(backupKey.id, 'hex'), this.prefix])
  }

  header(): Buffer {
    return this.head
  }

  /** Frames for every full {@link BACKUP_FRAME_BYTES} now buffered. */
  write(plain: Uint8Array): Buffer {
    if (this.ended) throw new Error('This backup was already ended.')
    // A copy: a caller may reuse its buffer for the next read.
    this.pending.push(Buffer.from(plain))
    this.pendingBytes += plain.byteLength
    // More than a frame, not a frame or more, so end() always has the rest.
    if (this.pendingBytes <= BACKUP_FRAME_BYTES) return Buffer.alloc(0)

    const all = Buffer.concat(this.pending)
    const frames: Buffer[] = []
    let offset = 0

    while (all.length - offset > BACKUP_FRAME_BYTES) {
      frames.push(this.frame(all.subarray(offset, offset + BACKUP_FRAME_BYTES), false))
      offset += BACKUP_FRAME_BYTES
    }

    this.pending = [Buffer.from(all.subarray(offset))]
    this.pendingBytes = all.length - offset
    return Buffer.concat(frames)
  }

  /** The last frame, holding whatever is still buffered. */
  end(): Buffer {
    if (this.ended) throw new Error('This backup was already ended.')

    this.ended = true
    const frame = this.frame(Buffer.concat(this.pending), true)
    this.pending = []
    this.pendingBytes = 0
    return frame
  }

  private frame(plain: Buffer, last: boolean): Buffer {
    if (this.index > 0xFFFFFFFF) throw new Error('A backup cannot hold more than 2^32 frames.')

    const cipher = createCipheriv('aes-256-gcm', this.backupKey.key, frameNonce(this.prefix, this.index++, last))
    cipher.setAAD(this.head)
    const sealed = Buffer.concat([cipher.update(plain), cipher.final()])
    const head = Buffer.alloc(FRAME_HEAD_BYTES)
    head[0] = last ? 1 : 0
    head.writeUInt32BE(sealed.length, 1)
    return Buffer.concat([head, sealed, cipher.getAuthTag()])
  }
}

/** Read exactly `length` bytes at `position`, or fewer at the end of the file. */
function readAt(fd: number, length: number, position: number, readSync: typeof import('node:fs').readSync): Buffer {
  const buffer = Buffer.alloc(length)
  let read = 0

  while (read < length) {
    const got = readSync(fd, buffer, read, length - read, position + read)
    if (got === 0) break

    read += got
  }

  return buffer.subarray(0, read)
}

/**
 * The plaintext of an encrypted dump, a frame at a time. Throws on the first
 * frame that does not authenticate, on a key other than the one it was made
 * with, and on a file that ends before its last frame or goes on after it.
 * Nothing is yielded from a frame before its tag has been checked.
 */
export async function* decryptedChunks(source: string, backupKey: BackupKey): AsyncGenerator<Buffer> {
  const { closeSync, openSync, readSync } = await import('node:fs')
  const fd = openSync(source, 'r')

  try {
    const head = readAt(fd, HEADER_BYTES, 0, readSync)
    if (head.length < HEADER_BYTES || !head.subarray(0, MAGIC.length).equals(MAGIC))
      throw new Error(`${source} is not an encrypted Stacks backup.`)

    const id = head.subarray(MAGIC.length, MAGIC.length + KEY_ID_BYTES).toString('hex')
    if (id !== backupKey.id)
      throw new Error(`${source} was encrypted with another backup key (id ${id}); this key's id is ${backupKey.id}.`)

    const prefix = head.subarray(MAGIC.length + KEY_ID_BYTES)

    let position = HEADER_BYTES

    for (let index = 0; ; index++) {
      const frameHead = readAt(fd, FRAME_HEAD_BYTES, position, readSync)
      if (frameHead.length === 0)
        throw new Error(`${source} ends before its last frame, so it was cut short.`)

      const flag = frameHead[0]
      const length = frameHead.length === FRAME_HEAD_BYTES ? frameHead.readUInt32BE(1) : -1
      if (frameHead.length < FRAME_HEAD_BYTES || (flag !== 0 && flag !== 1) || length > BACKUP_FRAME_BYTES)
        throw new Error(`${source}: frame ${index + 1} is unreadable, so the file was changed or is corrupt.`)

      const body = readAt(fd, length + TAG_BYTES, position + FRAME_HEAD_BYTES, readSync)
      if (body.length < length + TAG_BYTES)
        throw new Error(`${source} ends before its last frame, so it was cut short.`)

      const decipher = createDecipheriv('aes-256-gcm', backupKey.key, frameNonce(prefix, index, flag === 1))
      decipher.setAAD(head)
      decipher.setAuthTag(body.subarray(length))
      let plain: Buffer

      try {
        plain = Buffer.concat([decipher.update(body.subarray(0, length)), decipher.final()])
      }
      catch {
        throw new Error(`${source}: frame ${index + 1} does not authenticate, so the file was changed or is corrupt.`)
      }

      position += FRAME_HEAD_BYTES + length + TAG_BYTES
      if (plain.length) yield plain

      if (flag === 1) {
        if (readAt(fd, 1, position, readSync).length)
          throw new Error(`${source} goes on after its last frame, so the file was changed.`)

        return
      }
    }
  }
  finally {
    closeSync(fd)
  }
}

/** Encrypt `source` into `destination`, a frame at a time. */
export async function encryptFile(source: string, destination: string, backupKey: BackupKey): Promise<void> {
  const { closeSync, openSync, readSync, writeSync } = await import('node:fs')
  const encryptor = new BackupEncryptor(backupKey)
  const input = openSync(source, 'r')
  const output = openSync(destination, 'w', 0o600)

  try {
    const write = (bytes: Buffer): void => {
      for (let offset = 0; offset < bytes.length;) offset += writeSync(output, bytes, offset)
    }
    write(encryptor.header())
    const buffer = Buffer.alloc(BACKUP_FRAME_BYTES)

    for (;;) {
      const got = readSync(input, buffer, 0, buffer.length, null)
      if (got === 0) break

      write(encryptor.write(buffer.subarray(0, got)))
    }

    write(encryptor.end())
  }
  finally {
    closeSync(input)
    closeSync(output)
  }
}

/** Decrypt `source` into `destination`. Removes a partial result when it fails. */
export async function decryptFile(source: string, destination: string, backupKey: BackupKey): Promise<void> {
  const { closeSync, openSync, rmSync, writeSync } = await import('node:fs')
  const output = openSync(destination, 'w', 0o600)
  let done = false

  try {
    for await (const chunk of decryptedChunks(source, backupKey)) {
      for (let offset = 0; offset < chunk.length;) offset += writeSync(output, chunk, offset)
    }

    done = true
  }
  finally {
    closeSync(output)
    if (!done) rmSync(destination, { force: true })
  }
}

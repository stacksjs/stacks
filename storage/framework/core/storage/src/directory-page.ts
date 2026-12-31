/** Native directory cookies keep a restarted local inventory bounded in both I/O and memory. */
import { createHash } from 'node:crypto'
import { lstat, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Buffer } from 'node:buffer'
import type { DirectoryPage, DirectoryPageOptions } from './types'

export class DirectoryListingChangedError extends Error {
  constructor() { super('The directory changed during inventory. Restart this directory with a fresh cursor.'); this.name = 'DirectoryListingChangedError' }
}

export function directoryPageSize(options: DirectoryPageOptions): number {
  const size = options.limit ?? 100
  if (!Number.isInteger(size) || size < 1 || size > 1000) throw new TypeError('A directory page limit must be an integer from 1 to 1000')

  return size
}

/** Shallow pages only. Cookies are invalidated on any directory mutation, never silently skipped. */
export async function localDirectoryPage(fullPath: string, path: string, options: DirectoryPageOptions = {}): Promise<DirectoryPage> {
  const limit = directoryPageSize(options)
  if (process.platform !== 'darwin' && process.platform !== 'linux') throw new Error('Durable local directory pages require a POSIX host')

  let before
  try { before = await stat(fullPath, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !options.cursor) return { entries: [], nextCursor: null }
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new DirectoryListingChangedError()

    throw error
  }

  if (!before.isDirectory()) throw new Error('Directory pages require a directory')

  const rawIdentity = [fullPath, before.dev, before.ino, before.mtimeNs, before.ctimeNs].join(':')
  // Hash directory identity so cursors never leak raw server filesystem paths.
  const identity = createHash('sha256').update(rawIdentity, 'utf8').digest('base64url')
  let block = 0n
  let skip = 0

  if (options.cursor) {
    let decoded

    try {
      if (options.cursor.length > 8192) throw new TypeError('Invalid directory cursor')

      decoded = JSON.parse(Buffer.from(options.cursor, 'base64url').toString())
    }
    catch { throw new TypeError('Invalid directory cursor') }
    if (decoded?.v !== 1 || typeof decoded.block !== 'string' || !/^\d{1,19}$/.test(decoded.block) || BigInt(decoded.block) > 9223372036854775807n || !Number.isInteger(decoded.skip) || decoded.skip < 0 || decoded.skip > 32768) throw new TypeError('Invalid directory cursor')
    if (decoded.identity !== identity) throw new DirectoryListingChangedError()

    block = BigInt(decoded.block)
    skip = decoded.skip
  }
  // Loaded only for the POSIX page API; probe glibc + musl (Alpine) and fall back
  // gracefully to deterministic readdir pagination when FFI libc is unavailable.
  const { dlopen, FFIType, toArrayBuffer } = await import('bun:ffi')
  const darwin = process.platform === 'darwin'
  const errnoName = darwin ? '__error' : '__errno_location'
  const readName = darwin ? '__getdirentries64' : 'getdents64'
  const ffiSpec = {
    open: { args: [FFIType.cstring, FFIType.i32], returns: FFIType.i32 },
    lseek: { args: [FFIType.i32, FFIType.i64, FFIType.i32], returns: FFIType.i64 },
    [readName]: { args: darwin ? [FFIType.i32, FFIType.ptr, FFIType.u64, FFIType.ptr] : [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
    [errnoName]: { args: [], returns: FFIType.ptr },
  } as const
  const candidates = darwin
    ? ['/usr/lib/libSystem.B.dylib']
    : ['libc.so.6', 'libc.musl-x86_64.so.1', 'libc.musl-aarch64.so.1', 'libc.so.0']
  let libc: ReturnType<typeof dlopen<typeof ffiSpec>> | null = null

  for (const libName of candidates) {
    try {
      libc = dlopen(libName, ffiSpec)
      break
    }
    catch {
      // Try next libc candidate (e.g. musl on Alpine Linux)
    }
  }

  if (!libc) {
    // Portable fallback when neither glibc nor musl FFI symbol is loadable
    const all = (await readdir(fullPath, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    const startIdx = Number(block)
    if (startIdx > all.length) throw new TypeError('Invalid directory cursor boundary')

    const entries: DirectoryPage['entries'] = []
    let idx = startIdx

    while (idx < all.length && entries.length < limit) {
      const dirent = all[idx++]!
      if (dirent.isDirectory()) entries.push({ path: join(path, dirent.name), type: 'directory' })
      else if (dirent.isFile()) entries.push({ path: join(path, dirent.name), type: 'file' })
      else if (!dirent.isSymbolicLink()) {
        const info = await lstat(join(fullPath, dirent.name)).catch(() => null)
        if (info?.isFile() || info?.isDirectory()) entries.push({ path: join(path, dirent.name), type: info.isDirectory() ? 'directory' : 'file' })
      }
    }

    const after = await stat(fullPath, { bigint: true })
    const afterIdentity = createHash('sha256').update([fullPath, after.dev, after.ino, after.mtimeNs, after.ctimeNs].join(':'), 'utf8').digest('base64url')
    if (afterIdentity !== identity) throw new DirectoryListingChangedError()

    const ended = idx >= all.length
    return { entries, nextCursor: ended ? null : Buffer.from(JSON.stringify({ v: 1, identity, block: String(idx), skip: 0 })).toString('base64url') }
  }

  const api = libc.symbols
  let descriptor = -1

  try {
    const errno = new Int32Array(toArrayBuffer(api[errnoName]!()!, 0, 4))
    descriptor = api.open(Buffer.from(`${fullPath}\0`), 0)
    if (descriptor < 0) throw new Error(`Cannot open directory for inventory (errno ${errno[0]})`)
    if (BigInt(api.lseek(descriptor, block, 0)) < 0n) throw new Error(`Cannot resume directory inventory (errno ${errno[0]})`)

    const entries: DirectoryPage['entries'] = []
    const buffer = new Uint8Array(32768)
    const view = new DataView(buffer.buffer)
    const base = new BigInt64Array(1)
    let ended = false
    let scanned = 0

    while (scanned < limit) {
      const size = Number(darwin ? api[readName]!(descriptor, buffer, buffer.length, base) : api[readName]!(descriptor, buffer, buffer.length))
      if (size < 0) throw new Error(`Cannot read directory for inventory (errno ${errno[0]})`)
      if (skip > size || (!size && skip)) throw new TypeError('Invalid directory cursor boundary')

      if (!size) { ended = true; break }
      let offset = 0

      while (offset < size && scanned < limit) {
        const length = view.getUint16(offset + 16, true)
        const nameOffset = darwin ? 21 : 19
        if (length <= nameOffset || offset + length > size) throw new Error('Invalid native directory entry')

        const next = offset + length

        if (offset < skip) {
          if (next > skip) throw new TypeError('Invalid directory cursor boundary')

          offset = next
          continue
        }

        scanned++
        const nameBytes = buffer.subarray(offset + nameOffset, next)
        const end = nameBytes.indexOf(0)
        if (end < 0) throw new Error('Invalid native directory name')

        const name = Buffer.from(nameBytes.subarray(0, end)).toString()
        const kind = buffer[offset + (darwin ? 20 : 18)]
        offset = next
        if (name === '.' || name === '..') continue

        if (kind === 4 || kind === 8) entries.push({ path: join(path, name), type: kind === 4 ? 'directory' : 'file' })
        else if (kind === 0) {
          const info = await lstat(join(fullPath, name))
          if (info.isFile() || info.isDirectory()) entries.push({ path: join(path, name), type: info.isDirectory() ? 'directory' : 'file' })
        }
      }

      skip = offset

      if (offset === size) {
        block = BigInt(api.lseek(descriptor, 0n, 1))
        if (block < 0n) throw new Error(`Cannot checkpoint directory inventory (errno ${errno[0]})`)

        skip = 0
      }
    }

    const after = await stat(fullPath, { bigint: true })
    const afterIdentity = createHash('sha256').update([fullPath, after.dev, after.ino, after.mtimeNs, after.ctimeNs].join(':'), 'utf8').digest('base64url')
    if (afterIdentity !== identity) throw new DirectoryListingChangedError()

    return { entries, nextCursor: ended ? null : Buffer.from(JSON.stringify({ v: 1, identity, block: String(block), skip })).toString('base64url') }
  }
  finally {
    if (descriptor >= 0) api.close(descriptor)
    libc.close()
  }
}

import { Buffer } from 'node:buffer'
import { randomBytes } from 'node:crypto'
import { posix } from 'node:path'
import { assertByteRange, bytesInRange } from '../byte-range'
import { encodeStoragePath } from '../filesystem-common'
import { mimeFromExtension } from '../mime-from-extension'
import {
  type ChecksumOptions,
  type DirectoryEntry,
  type DirectoryListing,
  type FileContents,
  type GetStreamOptions,
  type ListOptions,
  type MimeTypeOptions,
  type PublicUrlOptions,
  type PutResult,
  type PutStreamOptions,
  type StatEntry,
  type StorageAdapter,
  type TemporaryUrlOptions,
  Visibility,
} from '../types'

export interface SftpStat {
  type: 'file' | 'directory'
  size: number
  lastModified: number
  mode?: number
}

export interface SftpDirEntry {
  name: string
  type: 'file' | 'directory'
  size?: number
  lastModified?: number
  mode?: number
}

/**
 * Pluggable SFTP client transport interface.
 *
 * Consumers may supply any SSH/SFTP library adapter (e.g. `ssh2-sftp-client`),
 * a mock client in unit tests, or rely on the built-in CLI SSH/SFTP transport.
 */
export interface SftpClientTransport {
  readFile(remotePath: string): Promise<Uint8Array>
  writeFile(remotePath: string, data: Uint8Array, mode?: number): Promise<void>
  deleteFile(remotePath: string): Promise<void>
  mkdir(remotePath: string, recursive?: boolean): Promise<void>
  rmdir(remotePath: string, recursive?: boolean): Promise<void>
  rename(fromPath: string, toPath: string): Promise<void>
  stat(remotePath: string): Promise<SftpStat | null>
  readdir(remotePath: string): Promise<SftpDirEntry[]>
  chmod(remotePath: string, mode: number): Promise<void>
  close?(): Promise<void>
}

export interface SftpStorageConfig {
  /** SFTP server hostname. */
  host?: string
  /** SFTP server port (default: 22). */
  port?: number
  /** SSH username. */
  username?: string
  /** Path to an SSH private key file (passed via `-i` to `ssh`). */
  privateKeyPath?: string
  /** Remote root directory / prefix (defaults to `'/'`). */
  root?: string
  /** Optional relative prefix appended beneath `root`. */
  prefix?: string
  /** Optional public base URL for `publicUrl()`. */
  url?: string
  /** StrictHostKeyChecking option for CLI transport (`'yes' | 'no' | 'accept-new'`). */
  strictHostKeyChecking?: 'yes' | 'no' | 'accept-new'
  /** Default visibility for newly written files. */
  visibility?: Visibility
  /** Optional pluggable SFTP client transport (overrides built-in CLI SSH transport). */
  client?: SftpClientTransport
}

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

/**
 * Built-in SSH/SFTP transport backed by system `ssh` via `Bun.spawn`.
 * Requires no third-party native addons when key-based SSH auth is configured.
 */
const ALLOWED_STRICT_HOST_KEY_CHECKING = new Set(['yes', 'no', 'accept-new'])
const UNSAFE_SSH_TOKEN_RE = /[\s\0\x01-\x1F\x7F]/

function assertSafeSshToken(value: string, label: string): void {
  if (!value || value.startsWith('-') || UNSAFE_SSH_TOKEN_RE.test(value)) {
    throw new Error(`[storage/sftp] Invalid ${label}: must not be empty, start with '-', or contain whitespace/control characters`)
  }
}

export class CliSftpTransport implements SftpClientTransport {
  private readonly host: string
  private readonly port: number
  private readonly username?: string
  private readonly privateKeyPath?: string
  private readonly strictHostKeyChecking: string

  constructor(config: Pick<SftpStorageConfig, 'host' | 'port' | 'username' | 'privateKeyPath' | 'strictHostKeyChecking'>) {
    if (!config.host) {
      throw new Error('[storage/sftp] host is required when no custom client transport is provided')
    }

    assertSafeSshToken(config.host, 'host')

    if (config.username !== undefined && config.username !== '') {
      assertSafeSshToken(config.username, 'username')
    }

    const strict = config.strictHostKeyChecking ?? 'accept-new'
    if (!ALLOWED_STRICT_HOST_KEY_CHECKING.has(strict)) {
      throw new Error(`[storage/sftp] Invalid strictHostKeyChecking value '${strict}' (expected 'yes', 'no', or 'accept-new')`)
    }

    const port = config.port ?? 22
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new RangeError(`[storage/sftp] Invalid SFTP port '${String(config.port)}' (expected integer 1-65535)`)
    }

    if (config.privateKeyPath !== undefined) {
      if (config.privateKeyPath.includes('\0') || config.privateKeyPath.startsWith('-'))
        throw new Error('[storage/sftp] Invalid privateKeyPath')
    }

    this.host = config.host
    this.port = port
    this.username = config.username
    this.privateKeyPath = config.privateKeyPath
    this.strictHostKeyChecking = strict
  }

  private readonly timeoutMs = 30_000

  private assertValidMode(mode: number): number {
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) {
      throw new RangeError(`[storage/sftp] Invalid POSIX file mode: ${String(mode)}`)
    }

    return mode
  }

  private buildSshArgs(remoteCommand: string): string[] {
    const target = this.username ? `${this.username}@${this.host}` : this.host
    const args = [
      'ssh',
      '-p',
      String(this.port),
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=15',
      '-o',
      `StrictHostKeyChecking=${this.strictHostKeyChecking}`,
    ]

    if (this.privateKeyPath) {
      args.push('-i', this.privateKeyPath)
    }

    args.push('--', target, remoteCommand)
    return args
  }

  private async exec(remoteCommand: string, stdinData?: Uint8Array): Promise<{ stdout: Uint8Array, stderr: string, exitCode: number }> {
    const proc = Bun.spawn(this.buildSshArgs(remoteCommand), {
      stdin: stdinData ? new Blob([stdinData as BlobPart]) : 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try { proc.kill('SIGKILL') } catch { /* ignore */ }
    }, this.timeoutMs)
    try {
      const [stdoutBuf, stderrText, exitCode] = await Promise.all([
        new Response(proc.stdout).arrayBuffer(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])

      if (timedOut) {
        throw new Error(`[storage/sftp] SSH command timed out after ${this.timeoutMs}ms`)
      }

      return {
        stdout: new Uint8Array(stdoutBuf),
        stderr: stderrText.trim(),
        exitCode,
      }
    }
    finally {
      clearTimeout(timer)
    }
  }

  async readFile(remotePath: string): Promise<Uint8Array> {
    const { stdout, stderr, exitCode } = await this.exec(`cat -- ${shellQuote(remotePath)}`)
    if (exitCode !== 0) {
      throw new Error(`[storage/sftp] Failed to read '${remotePath}': ${stderr || `exit ${exitCode}`}`)
    }

    return stdout
  }

  async writeFile(remotePath: string, data: Uint8Array, mode?: number): Promise<void> {
    const dir = posix.dirname(remotePath)
    const base = posix.basename(remotePath)
    const tmpPath = posix.join(dir, `.${base}.${randomBytes(6).toString('hex')}.tmp`)
    const validMode = mode !== undefined ? this.assertValidMode(mode) : undefined
    const chmodCmd = validMode !== undefined ? ` && chmod ${validMode.toString(8)} -- ${shellQuote(tmpPath)}` : ''
    // Stage into a 0600 temp file (umask 077), apply target mode BEFORE atomic mv, and remove tmp on failure.
    const cmd = `mkdir -p -- ${shellQuote(dir)} && (umask 077 && cat > ${shellQuote(tmpPath)}${chmodCmd} && mv -f -- ${shellQuote(tmpPath)} ${shellQuote(remotePath)}) || { rm -f -- ${shellQuote(tmpPath)}; exit 1; }`
    const { stderr, exitCode } = await this.exec(cmd, data)
    if (exitCode !== 0) {
      throw new Error(`[storage/sftp] Failed to write '${remotePath}': ${stderr || `exit ${exitCode}`}`)
    }
  }

  async deleteFile(remotePath: string): Promise<void> {
    const { stderr, exitCode } = await this.exec(`rm -f -- ${shellQuote(remotePath)}`)
    if (exitCode !== 0) {
      throw new Error(`[storage/sftp] Failed to delete '${remotePath}': ${stderr || `exit ${exitCode}`}`)
    }
  }

  async mkdir(remotePath: string, recursive = true): Promise<void> {
    const flag = recursive ? '-p ' : ''
    const { stderr, exitCode } = await this.exec(`mkdir ${flag}-- ${shellQuote(remotePath)}`)
    if (exitCode !== 0) {
      throw new Error(`[storage/sftp] Failed to mkdir '${remotePath}': ${stderr || `exit ${exitCode}`}`)
    }
  }

  async rmdir(remotePath: string, recursive = true): Promise<void> {
    const cmd = recursive ? `rm -rf -- ${shellQuote(remotePath)}` : `rmdir -- ${shellQuote(remotePath)}`
    const { stderr, exitCode } = await this.exec(cmd)
    if (exitCode !== 0) {
      throw new Error(`[storage/sftp] Failed to rmdir '${remotePath}': ${stderr || `exit ${exitCode}`}`)
    }
  }

  async rename(fromPath: string, toPath: string): Promise<void> {
    const dstDir = posix.dirname(toPath)
    const { stderr, exitCode } = await this.exec(
      `mkdir -p -- ${shellQuote(dstDir)} && mv -f -- ${shellQuote(fromPath)} ${shellQuote(toPath)}`,
    )

    if (exitCode !== 0) {
      throw new Error(`[storage/sftp] Failed to rename '${fromPath}' to '${toPath}': ${stderr || `exit ${exitCode}`}`)
    }
  }

  async stat(remotePath: string): Promise<SftpStat | null> {
    const cmd = `if [ -e ${shellQuote(remotePath)} ]; then `
      + `if [ -d ${shellQuote(remotePath)} ]; then t=d; else t=f; fi; `
      + `stat -c "$t %s %Y %a" -- ${shellQuote(remotePath)} 2>/dev/null || stat -f "$t %z %m %Lp" -- ${shellQuote(remotePath)}; `
      + `else exit 44; fi`
    const { stdout, stderr, exitCode } = await this.exec(cmd)
    if (exitCode === 44) return null

    if (exitCode !== 0) {
      throw new Error(`[storage/sftp] Failed to stat '${remotePath}': ${stderr || `exit ${exitCode}`}`)
    }

    const line = new TextDecoder().decode(stdout).trim()
    const [typeFlag, sizeStr, mtimeStr, modeStr] = line.split(/\s+/)
    return {
      type: typeFlag === 'd' ? 'directory' : 'file',
      size: Number(sizeStr) || 0,
      lastModified: (Number(mtimeStr) || 0) * 1000,
      mode: modeStr ? Number.parseInt(modeStr, 8) : undefined,
    }
  }

  async readdir(remotePath: string): Promise<SftpDirEntry[]> {
    const cmd = `if [ -d ${shellQuote(remotePath)} ]; then ls -1Ap -- ${shellQuote(remotePath)}; fi`
    const { stdout, stderr, exitCode } = await this.exec(cmd)
    if (exitCode !== 0) {
      throw new Error(`[storage/sftp] Failed to readdir '${remotePath}': ${stderr || `exit ${exitCode}`}`)
    }

    const output = new TextDecoder().decode(stdout).trim()
    if (!output) return []

    return output.split('\n').filter(Boolean).map((entry) => {
      if (entry.endsWith('/')) {
        return { name: entry.slice(0, -1), type: 'directory' as const }
      }

      return { name: entry, type: 'file' as const }
    })
  }

  async chmod(remotePath: string, mode: number): Promise<void> {
    const validMode = this.assertValidMode(mode)
    const { stderr, exitCode } = await this.exec(`chmod ${validMode.toString(8)} -- ${shellQuote(remotePath)}`)
    if (exitCode !== 0) {
      throw new Error(`[storage/sftp] Failed to chmod '${remotePath}': ${stderr || `exit ${exitCode}`}`)
    }
  }
}

async function contentsToUint8Array(contents: FileContents, signal?: AbortSignal): Promise<Uint8Array> {
  signal?.throwIfAborted()

  if (typeof contents === 'string') {
    return new TextEncoder().encode(contents)
  }

  if (contents instanceof Uint8Array) {
    return new Uint8Array(contents)
  }

  const stream = contents as unknown as { getReader?: ReadableStream['getReader'] }
  if (typeof stream.getReader !== 'function') {
    throw new TypeError('[storage/sftp] contents must be a string, Uint8Array, Buffer, or web ReadableStream')
  }

  const reader = (contents as ReadableStream<Uint8Array>).getReader()
  const chunks: Uint8Array[] = []

  try {
    while (true) {
      signal?.throwIfAborted()
      const { done, value } = await reader.read()
      if (done) break

      if (value) chunks.push(new Uint8Array(value))
    }
  }
  finally {
    reader.releaseLock()
  }

  const total = chunks.reduce((sum, c) => sum + c.length, 0)
  const out = new Uint8Array(total)
  let offset = 0

  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }

  return out
}

/**
 * SFTP Storage Adapter implementing {@link StorageAdapter}.
 *
 * Supports path prefixing/containment, pluggable transport (native CLI SSH
 * or any injected {@link SftpClientTransport}), visibility via POSIX mode
 * bits (`0o644` public / `0o600` private), copy/move, recursive listing,
 * and streaming helpers.
 */
export class SftpStorageAdapter implements StorageAdapter {
  private readonly transport: SftpClientTransport
  private readonly root: string
  private readonly publicBaseUrl?: string
  private readonly defaultVisibility: Visibility

  constructor(config: SftpStorageConfig) {
    const baseRoot = posix.normalize(config.root || '/')
    const cleanPrefix = (config.prefix || '').replace(/^\/+/, '').replace(/\/+$/, '')
    this.root = cleanPrefix ? posix.join(baseRoot, cleanPrefix) : baseRoot
    this.publicBaseUrl = config.url?.replace(/\/+$/, '')
    this.defaultVisibility = config.visibility ?? Visibility.PRIVATE
    this.transport = config.client ?? new CliSftpTransport(config)
  }

  private normalizeRelPath(path: string): string {
    if (path.includes('\0')) {
      throw new Error('[storage/sftp] Path must not contain null bytes')
    }

    const slashed = path.replace(/\\/g, '/')
    if (slashed.split('/').includes('..')) {
      throw new Error(`[storage/sftp] Invalid path traversal: ${path}`)
    }

    const normalized = posix.normalize(`/${slashed}`).replace(/^\/+/, '')
    if (normalized === '.' || normalized === '') return ''

    return normalized
  }

  private resolveRemotePath(path: string): string {
    const rel = this.normalizeRelPath(path)
    const resolved = rel ? posix.join(this.root, rel) : this.root
    const normalizedRoot = this.root.endsWith('/') && this.root.length > 1
      ? this.root.slice(0, -1)
      : this.root

    if (
      normalizedRoot !== '/'
      && resolved !== normalizedRoot
      && !resolved.startsWith(`${normalizedRoot}/`)
    ) {
      throw new Error(`[storage/sftp] Path escapes configured root: ${path}`)
    }

    return resolved
  }

  private modeForVisibility(visibility: Visibility): number {
    return visibility === Visibility.PUBLIC ? 0o644 : 0o600
  }

  private visibilityFromMode(mode?: number): Visibility {
    if (mode === undefined) return this.defaultVisibility
    // World-readable bit (0o004) indicates public visibility
    return (mode & 0o004) !== 0 ? Visibility.PUBLIC : Visibility.PRIVATE
  }

  async write(path: string, contents: FileContents): Promise<PutResult> {
    const rel = this.normalizeRelPath(path)
    const remote = this.resolveRemotePath(rel)
    const data = await contentsToUint8Array(contents)
    const parent = posix.dirname(remote)

    if (parent && parent !== this.root) {
      await this.transport.mkdir(parent, true)
    }

    await this.transport.writeFile(remote, data, this.modeForVisibility(this.defaultVisibility))
    return {
      path: rel,
      size: data.byteLength,
      contentType: mimeFromExtension(rel),
      lastModified: Date.now(),
    }
  }

  async read(path: string): Promise<Uint8Array> {
    return this.readToUint8Array(path)
  }

  async readToUint8Array(path: string): Promise<Uint8Array> {
    const remote = this.resolveRemotePath(path)
    return this.transport.readFile(remote)
  }

  async readToString(path: string): Promise<string> {
    const bytes = await this.readToUint8Array(path)
    return new TextDecoder().decode(bytes)
  }

  async readToBuffer(path: string): Promise<Buffer> {
    const bytes = await this.readToUint8Array(path)
    return Buffer.from(bytes)
  }

  async getStream(path: string, options?: GetStreamOptions): Promise<ReadableStream<Uint8Array>> {
    options?.signal?.throwIfAborted()
    const bytes = await this.readToUint8Array(path)
    options?.signal?.throwIfAborted()
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    })
  }

  async getRange(path: string, start: number, end?: number, options?: GetStreamOptions): Promise<ReadableStream<Uint8Array>> {
    assertByteRange(path, start, end)
    options?.signal?.throwIfAborted()
    return bytesInRange(await this.readToUint8Array(path), start, end)
  }

  async putStream(path: string, stream: ReadableStream<Uint8Array>, options?: PutStreamOptions): Promise<PutResult> {
    const data = await contentsToUint8Array(stream, options?.signal)
    const result = await this.write(path, data)
    return {
      ...result,
      contentType: options?.contentType || result.contentType,
    }
  }

  async deleteFile(path: string): Promise<void> {
    const remote = this.resolveRemotePath(path)
    const existing = await this.transport.stat(remote)
    if (!existing) return

    await this.transport.deleteFile(remote)
  }

  async deleteDirectory(path: string): Promise<void> {
    const rel = this.normalizeRelPath(path)
    if (!rel) {
      throw new Error('[storage/sftp] Refusing to delete configured storage root directory')
    }

    const remote = this.resolveRemotePath(rel)
    if (remote === this.root || remote === '/') {
      throw new Error('[storage/sftp] Refusing to delete configured storage root directory')
    }

    const existing = await this.transport.stat(remote)
    if (!existing) return

    await this.transport.rmdir(remote, true)
  }

  async createDirectory(path: string): Promise<void> {
    const remote = this.resolveRemotePath(path)
    await this.transport.mkdir(remote, true)
  }

  async moveFile(from: string, to: string): Promise<void> {
    const srcRel = this.normalizeRelPath(from)
    const dstRel = this.normalizeRelPath(to)
    if (srcRel === dstRel) return

    const srcRemote = this.resolveRemotePath(srcRel)
    const dstRemote = this.resolveRemotePath(dstRel)
    const dstParent = posix.dirname(dstRemote)

    if (dstParent && dstParent !== this.root) {
      await this.transport.mkdir(dstParent, true)
    }

    await this.transport.rename(srcRemote, dstRemote)
  }

  async copyFile(from: string, to: string): Promise<void> {
    const srcRel = this.normalizeRelPath(from)
    const dstRel = this.normalizeRelPath(to)
    if (srcRel === dstRel) return

    const data = await this.readToUint8Array(srcRel)
    const srcStat = await this.transport.stat(this.resolveRemotePath(srcRel))
    const dstRemote = this.resolveRemotePath(dstRel)
    const dstParent = posix.dirname(dstRemote)

    if (dstParent && dstParent !== this.root) {
      await this.transport.mkdir(dstParent, true)
    }

    await this.transport.writeFile(dstRemote, data, srcStat?.mode ?? this.modeForVisibility(this.defaultVisibility))
  }

  async stat(path: string): Promise<StatEntry> {
    const rel = this.normalizeRelPath(path)
    const remote = this.resolveRemotePath(rel)
    const info = await this.transport.stat(remote)
    if (!info) {
      throw new Error(`File not found: ${path}`)
    }

    return {
      path: rel,
      type: info.type,
      visibility: this.visibilityFromMode(info.mode),
      size: info.size,
      lastModified: info.lastModified,
      mimeType: info.type === 'file' ? mimeFromExtension(rel) : undefined,
      metadata: info.mode !== undefined ? { mode: info.mode } : undefined,
    }
  }

  list(path: string, options?: ListOptions): DirectoryListing {
    const deep = options?.deep ?? false
    const startRel = this.normalizeRelPath(path)
    const self = this

    async function* walk(relDir: string): AsyncGenerator<DirectoryEntry> {
      const remoteDir = self.resolveRemotePath(relDir)
      const existing = await self.transport.stat(remoteDir)
      if (!existing || existing.type !== 'directory') return

      const items = await self.transport.readdir(remoteDir)

      for (const item of items) {
        if (item.name === '.' || item.name === '..') continue

        const childRel = relDir ? `${relDir}/${item.name}` : item.name
        yield { path: childRel, type: item.type }

        if (deep && item.type === 'directory') {
          yield* walk(childRel)
        }
      }
    }

    return {
      [Symbol.asyncIterator]: () => walk(startRel),
    }
  }

  async changeVisibility(path: string, visibility: Visibility): Promise<void> {
    const remote = this.resolveRemotePath(path)
    const info = await this.transport.stat(remote)
    if (!info) {
      throw new Error(`File not found: ${path}`)
    }

    await this.transport.chmod(remote, this.modeForVisibility(visibility))
  }

  async visibility(path: string): Promise<Visibility> {
    const stats = await this.stat(path)
    return stats.visibility
  }

  async fileExists(path: string): Promise<boolean> {
    const remote = this.resolveRemotePath(path)
    const info = await this.transport.stat(remote)
    return info !== null && info.type === 'file'
  }

  async directoryExists(path: string): Promise<boolean> {
    const remote = this.resolveRemotePath(path)
    const info = await this.transport.stat(remote)
    return info !== null && info.type === 'directory'
  }

  async publicUrl(path: string, options?: PublicUrlOptions): Promise<string> {
    const rel = this.normalizeRelPath(path)
    const base = options?.domain?.replace(/\/+$/, '') || this.publicBaseUrl
    if (!base) {
      throw new Error('[storage/sftp] publicUrl requires a configured `url` or `options.domain`')
    }
    // Encoded as S3 and Azure do: a raw `#` or space cut the URL short.
    return `${base}/${encodeStoragePath(rel)}`
  }

  async temporaryUrl(_path: string, _options: TemporaryUrlOptions): Promise<string> {
    throw new Error('[storage/sftp] SFTP adapter does not support signed temporary URLs directly')
  }

  async checksum(path: string, options?: ChecksumOptions): Promise<string> {
    const algo = options?.algorithm || 'sha256'
    const bytes = await this.readToUint8Array(path)
    const hasher = new Bun.CryptoHasher(algo)
    hasher.update(bytes)
    return hasher.digest('hex')
  }

  async mimeType(path: string, options?: MimeTypeOptions): Promise<string> {
    if (options?.useExtension) {
      return mimeFromExtension(path)
    }

    await this.stat(path)
    return mimeFromExtension(path)
  }

  async lastModified(path: string): Promise<number> {
    const stats = await this.stat(path)
    return stats.lastModified
  }

  async fileSize(path: string): Promise<number> {
    const stats = await this.stat(path)
    return stats.size
  }

  async close(): Promise<void> {
    await this.transport.close?.()
  }
}

export function createSftpStorage(config: SftpStorageConfig): SftpStorageAdapter {
  return new SftpStorageAdapter(config)
}

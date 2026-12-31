import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { closeSync, createReadStream, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, renameSync, rmSync, statfsSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import process from 'node:process'
import { parseEnv } from 'node:util'

export const GiB: number = 1024 ** 3

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8'))
}

export function atomicWrite(path: string, content: string | Uint8Array, mode = 0o600): void {
  const scratch = mkdtempSync(join(dirname(path), '.write-'))
  const temporary = join(scratch, 'file')

  try {
    const descriptor = openSync(temporary, 'wx', mode)

    try {
      writeFileSync(descriptor, content)
      fsyncSync(descriptor)
    }
    finally {
      closeSync(descriptor)
    }

    renameSync(temporary, path)
  }
  finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

export function saveJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  atomicWrite(path, `${JSON.stringify(value, null, 2)}\n`)
}

export function envValues(path: string): Record<string, string | undefined> {
  return parseEnv(readFileSync(path, 'utf8'))
}

export function requirePrivateDirectory(path: string): void {
  const stats = lstatSync(path)
  if (!stats.isDirectory() || stats.uid !== process.geteuid?.() || (stats.mode & 0o077))
    throw new Error('Staging must be a dedicated private directory owned by the operator')
}

export function freeBytes(path: string): number {
  const stats = statfsSync(path)
  return stats.bavail * stats.bsize
}

export async function digest(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path))
    hash.update(chunk)
  return hash.digest('hex')
}

export async function withScratch<T>(prefix: string, operation: (path: string) => Promise<T>): Promise<T> {
  const path = mkdtempSync(prefix)

  try {
    return await operation(path)
  }
  finally {
    rmSync(path, { recursive: true, force: true })
  }
}

interface CommandOptions {
  input?: string
  output?: string
  logErrorsToOutput?: boolean
  discardOutput?: boolean
  timeoutMs?: number
  interruptOnTimeout?: boolean
  env?: Record<string, string | undefined>
}

/** How much of a failed command's error output is kept for its diagnosis. */
const STDERR_TAIL_BYTES = 8192

/**
 * A command that exited unsuccessfully. `stderr` is the end of its error
 * output, so a caller can tell one failure from another (a Restic lock
 * conflict from a wrong password) instead of only an exit code.
 */
export class CommandError extends Error {
  constructor(message: string, readonly stderr: string) {
    super(message)
    this.name = 'CommandError'
  }
}

// Drains the stream so a chatty command never blocks on a full pipe, and
// keeps only its end, where a failing command states why.
async function tail(stream: ReadableStream<Uint8Array>): Promise<string> {
  let kept = new Uint8Array(0)

  for await (const chunk of stream) {
    const joined = new Uint8Array(kept.length + chunk.length)
    joined.set(kept)
    joined.set(chunk, kept.length)
    kept = joined.length > STDERR_TAIL_BYTES ? joined.slice(joined.length - STDERR_TAIL_BYTES) : joined
  }

  return new TextDecoder().decode(kept)
}

function fileTail(path: string): string {
  const descriptor = openSync(path, 'r')

  try {
    const size = fstatSync(descriptor).size
    const length = Math.min(size, STDERR_TAIL_BYTES)
    const buffer = Buffer.alloc(length)
    readSync(descriptor, buffer, 0, length, size - length)
    return buffer.toString('utf8')
  }
  finally {
    closeSync(descriptor)
  }
}

function lastLine(text: string): string {
  const line = text.split('\n').map(item => item.trim()).filter(Boolean).at(-1) ?? ''
  return line.length > 300 ? `${line.slice(0, 300)}...` : line
}

export async function command(args: string[], options: CommandOptions = {}): Promise<string> {
  const output = options.output ? openSync(options.output, 'w', 0o600) : undefined
  const errorsInOutput = options.logErrorsToOutput === true && output !== undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  let escalation: ReturnType<typeof setTimeout> | undefined
  let timedOut = false

  try {
    const timeout = options.timeoutMs ?? 1_200_000
    const child = Bun.spawn(args, {
      stdin: options.input ? Bun.file(options.input) : 'ignore',
      stdout: output ?? (options.discardOutput ? 'ignore' : 'pipe'),
      stderr: errorsInOutput ? output : 'pipe',
      env: options.env,
      timeout: options.interruptOnTimeout ? 0 : timeout,
      killSignal: 'SIGKILL',
    })

    if (options.interruptOnTimeout && timeout > 0) {
      deadline = setTimeout(() => {
        timedOut = true
        child.kill('SIGINT')
        escalation = setTimeout(() => child.kill('SIGKILL'), 30_000)
      }, timeout)
    }

    const [stdout, piped, code] = await Promise.all([
      child.stdout && typeof child.stdout !== 'number' ? new Response(child.stdout).text() : '',
      child.stderr && typeof child.stderr !== 'number' ? tail(child.stderr) : '',
      child.exited,
    ])
    const name = basename(args[0] ?? 'command')
    if (timedOut)
      throw new Error(`${name} timed out`)

    if (code !== 0 || child.signalCode) {
      const stderr = errorsInOutput ? fileTail(options.output!) : piped
      const reason = lastLine(stderr)
      throw new CommandError(`${name} failed (${child.signalCode || `exit ${code}`})${reason ? `: ${reason}` : ''}`, stderr)
    }

    return stdout
  }
  finally {
    clearTimeout(deadline)
    clearTimeout(escalation)
    if (output !== undefined)
      closeSync(output)
  }
}

/** A large database on a busy host outlasts the default command limit. Restores get the same two hours. */
const DUMP_TIMEOUT_MS = 7_200_000

/**
 * Write a database dump that never takes the last 2 GiB of its filesystem.
 *
 * `recoveryCopies` is how many restored copies must fit beside the dump while
 * it is verified. The dump is stopped at its share of the free space, so the
 * space it needs is measured by writing it. A live database is a poor estimate:
 * a compressed dump leaves out indexes and can be a tenth of its size.
 */
export async function atomicDump(target: string, args: string[], validate?: (file: string) => Promise<unknown>, recoveryCopies = 0): Promise<void> {
  await withScratch(join(dirname(target), '.dump-'), async (scratch) => {
    const partial = join(scratch, basename(target))
    const limit = Math.floor((freeBytes(scratch) - 2 * GiB) / (1 + recoveryCopies))
    if (limit <= 0)
      throw new Error('Insufficient free space for dump')
    // runuser resets RLIMIT_FSIZE. Apply the limit after switching users.
    const position = args[0] === 'runuser' ? args.indexOf('--') + 1 : 0
    const bounded = [...args.slice(0, position), 'prlimit', `--fsize=${limit}:${limit}`, '--', ...args.slice(position)]

    try {
      await command(bounded, { output: partial, timeoutMs: DUMP_TIMEOUT_MS })
    }
    catch (error) {
      if (Bun.file(partial).size >= limit)
        throw new Error(`Insufficient snapshot/recovery space in ${dirname(target)} (the dump reached its limit of ${limit} bytes)`, { cause: error })

      throw error
    }

    if (Bun.file(partial).size === 0)
      throw new Error('Empty database dump')

    await validate?.(partial)
    renameSync(partial, target)
  })
}

export function validateSqlite(path: string): void {
  using db = new Database(path, { readonly: true })
  const result = db.query<{ quick_check: string }, []>('PRAGMA quick_check').all()
  if (result.length !== 1 || result[0]?.quick_check !== 'ok')
    throw new Error('SQLite recovery integrity check failed')

  db.query('SELECT count(*) FROM sqlite_schema').get()
}

const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]/

export async function sqliteSnapshot(source: string, target: string): Promise<void> {
  if (CONTROL_CHARS_RE.test(source) || CONTROL_CHARS_RE.test(target))
    throw new Error('SQLite snapshot paths must not contain control characters')

  await withScratch(join(dirname(target), '.sqlite-'), async (scratch) => {
    // Use a fixed safe filename inside the scratch dir so untrusted basenames
    // can never inject sqlite3 dot-commands (e.g. newline + `.shell ...`).
    const partial = join(scratch, 'snapshot.sqlite')
    if (CONTROL_CHARS_RE.test(partial))
      throw new Error('SQLite snapshot scratch path contains control characters')
    // SQLite's online backup includes committed WAL pages, but starts over
    // whenever another process commits, so a busy database never finishes. In
    // WAL mode an open read transaction pins one version for the whole copy
    // without blocking writers. In other modes it would block them, so those
    // keep the plain backup. The deadline covers both.
    const sqlite = ['sqlite3', '-readonly', '-bail', '-cmd', '.timeout 30000', source]
    const copy = `.backup "${partial.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
    const wal = (await command([...sqlite, 'PRAGMA journal_mode'])).trim() === 'wal'
    await command([...sqlite, ...(wal ? ['BEGIN', 'SELECT count(*) FROM sqlite_schema', copy, 'COMMIT'] : [copy])], { timeoutMs: 600_000 })
    // The archive contains a single database file. Leaving the copied header
    // in WAL mode would make some read-only SQLite readers require sidecars.
    await command(['sqlite3', partial, 'PRAGMA journal_mode = DELETE'])
    validateSqlite(partial)
    renameSync(partial, target)
  })
}

export function requireRoot(): void {
  if (process.geteuid?.() !== 0)
    throw new Error('Root is required')
}

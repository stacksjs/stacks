import { createHash, randomUUID } from 'node:crypto'
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { frameworkRuntimePath, projectPath } from '@stacksjs/path'
import { serializeEnvironmentValue } from '../../../../resources/functions/dashboard/environment-value'

const MAX_ENV_BYTES = 1024 * 1024
const ENV_KEY_PATTERN = /^[A-Z_][A-Z0-9_]*$/

export interface EnvironmentFileIssue {
  line: number
  message: string
}

export interface EnvironmentFileState {
  /** The file's name in the project directory: `.env`, `.env.development`, ... */
  path: string
  content: string
  revision: string
  exists: boolean
  updatedAt: string | null
  backup: {
    content: string
    exists: boolean
    updatedAt: string | null
  }
}

export interface EnvironmentFileOptions {
  /** The file's name in the project directory. Default `.env`. */
  name?: string
  /** Where it is. Default: `name` in the project root. */
  envPath?: string
  /** Where the content it replaced is kept. Default: {@link environmentBackupPath}. */
  backupPath?: string
}

/**
 * Where the dashboard keeps the content an env file had before its latest
 * save: one backup per file, so saving `.env.development` does not replace
 * the copy of `.env`. `.env` keeps the location it always had.
 */
export function environmentBackupPath(file: string): string {
  return frameworkRuntimePath(file === '.env' ? 'dashboard/environment.backup' : `dashboard/environment${file.slice('.env'.length)}.backup`)
}

export type EnvironmentEntryUpdates = Record<string, string>

function resolvedPaths(options: EnvironmentFileOptions = {}): { name: string, envPath: string, backupPath: string } {
  const name = options.name ?? '.env'
  return {
    name,
    envPath: options.envPath ?? projectPath(name),
    backupPath: options.backupPath ?? environmentBackupPath(name),
  }
}

async function optionalFile(path: string): Promise<{ content: string, exists: boolean, updatedAt: string | null }> {
  try {
    const [content, metadata] = await Promise.all([
      readFile(path, 'utf8'),
      stat(path),
    ])

    return {
      content,
      exists: true,
      updatedAt: metadata.mtime.toISOString(),
    }
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { content: '', exists: false, updatedAt: null }
    throw error
  }
}

function revisionFor(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

function parseEnvironmentValue(source: string): string {
  const value = source.trim()
  if (value.length < 2)
    return value

  const quote = value[0]
  if ((quote !== '"' && quote !== '\'') || value.at(-1) !== quote)
    return value

  const inner = value.slice(1, -1)
  if (quote === '\'')
    return inner

  return inner.replace(/\\([\\n"])/g, (_, char: string) => (char === 'n' ? '\n' : char))
}

function hasClosingDoubleQuote(source: string, startIndex: number): boolean {
  let escaped = false
  for (let i = startIndex; i < source.length; i++) {
    const ch = source[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (ch === '"')
      return true
  }
  return false
}

const envWriteQueues = new Map<string, Promise<void>>()

async function withEnvFileLock<T>(envPath: string, task: () => Promise<T>): Promise<T> {
  const previous = envWriteQueues.get(envPath) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  envWriteQueues.set(envPath, current)
  await previous
  try {
    return await task()
  }
  finally {
    release()
    if (envWriteQueues.get(envPath) === current)
      envWriteQueues.delete(envPath)
  }
}

/**
 * Write a file the way an env file has to be written: whole or not at all
 * (a same-directory rename), and readable by its owner only.
 */
export async function atomicWrite(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporaryPath = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`,
  )

  try {
    await writeFile(temporaryPath, content, { encoding: 'utf8', mode: 0o600 })
    await rename(temporaryPath, path)
    await chmod(path, 0o600)
  }
  finally {
    await rm(temporaryPath, { force: true })
  }
}

export function validateEnvironmentFile(content: string): EnvironmentFileIssue[] {
  const issues: EnvironmentFileIssue[] = []

  if (Buffer.byteLength(content, 'utf8') > MAX_ENV_BYTES) {
    issues.push({ line: 0, message: 'The environment file must be 1 MB or smaller.' })
    return issues
  }

  if (content.includes('\0')) {
    issues.push({ line: 0, message: 'The environment file cannot contain null bytes.' })
    return issues
  }

  const seen = new Map<string, number>()
  const lines = content.replace(/\r\n?/g, '\n').split('\n')
  let inMultilineQuote = false
  let multilineStartLine = 0

  for (const [index, sourceLine] of lines.entries()) {
    const lineNumber = index + 1
    if (inMultilineQuote) {
      if (hasClosingDoubleQuote(sourceLine, 0))
        inMultilineQuote = false
      continue
    }

    const line = sourceLine.trim()
    if (!line || line.startsWith('#'))
      continue

    const separator = line.indexOf('=')
    if (separator < 1) {
      issues.push({ line: lineNumber, message: 'Expected KEY=value.' })
      continue
    }

    const key = line.slice(0, separator).trim()
    if (!ENV_KEY_PATTERN.test(key)) {
      issues.push({
        line: lineNumber,
        message: 'Keys must use uppercase letters, numbers, and underscores.',
      })
      continue
    }

    const previousLine = seen.get(key)
    if (previousLine) {
      issues.push({
        line: lineNumber,
        message: `${key} is already defined on line ${previousLine}.`,
      })
      continue
    }

    seen.set(key, lineNumber)
    const rawValue = line.slice(separator + 1).trimStart()
    if (rawValue.startsWith('"') && !hasClosingDoubleQuote(rawValue, 1)) {
      inMultilineQuote = true
      multilineStartLine = lineNumber
    }
  }

  if (inMultilineQuote) {
    issues.push({ line: multilineStartLine, message: 'Unterminated quoted value.' })
  }

  return issues
}

export function parseEnvironmentEntries(content: string): Record<string, string> {
  const entries: Record<string, string> = {}
  const lines = content.replace(/\r\n?/g, '\n').split('\n')

  for (let i = 0; i < lines.length; i++) {
    const sourceLine = lines[i] ?? ''
    const line = sourceLine.trim()
    if (!line || line.startsWith('#'))
      continue

    const separator = line.indexOf('=')
    if (separator < 1)
      continue

    const key = line.slice(0, separator).trim()
    if (!ENV_KEY_PATTERN.test(key))
      continue

    let rawValue = sourceLine.slice(sourceLine.indexOf('=') + 1).trimStart()
    if (rawValue.startsWith('"') && !hasClosingDoubleQuote(rawValue, 1)) {
      const parts = [rawValue]
      while (i + 1 < lines.length) {
        i++
        const nextLine = lines[i] ?? ''
        parts.push(nextLine)
        if (hasClosingDoubleQuote(nextLine, 0))
          break
      }
      rawValue = parts.join('\n')
    }

    entries[key] = parseEnvironmentValue(rawValue)
  }

  return entries
}

export function applyEnvironmentEntries(content: string, updates: EnvironmentEntryUpdates): string {
  const pending = new Map(Object.entries(updates))
  const lines = content.split('\n')

  for (let index = 0; index < lines.length; index++) {
    const sourceLine = lines[index]
    if (sourceLine === undefined)
      continue

    const separator = sourceLine.indexOf('=')
    if (separator < 1)
      continue

    const key = sourceLine.slice(0, separator).trim()
    const value = pending.get(key)
    if (value === undefined)
      continue

    lines[index] = `${key}=${serializeEnvironmentValue(value)}`
    pending.delete(key)
  }

  while (lines.length && !lines.at(-1)?.trim())
    lines.pop()

  if (pending.size && lines.length)
    lines.push('')

  for (const [key, value] of pending)
    lines.push(`${key}=${serializeEnvironmentValue(value)}`)

  return `${lines.join('\n')}\n`
}

export async function readEnvironmentFile(options: EnvironmentFileOptions = {}): Promise<EnvironmentFileState> {
  const paths = resolvedPaths(options)
  const [environment, backup] = await Promise.all([
    optionalFile(paths.envPath),
    optionalFile(paths.backupPath),
  ])

  return {
    path: paths.name,
    content: environment.content,
    revision: revisionFor(environment.content),
    exists: environment.exists,
    updatedAt: environment.updatedAt,
    backup,
  }
}

export async function updateEnvironmentFile(
  content: string,
  expectedRevision: string,
  options: EnvironmentFileOptions = {},
): Promise<{ state?: EnvironmentFileState, issues?: EnvironmentFileIssue[], conflict?: boolean }> {
  const issues = validateEnvironmentFile(content)
  if (issues.length)
    return { issues }

  const paths = resolvedPaths(options)
  return await withEnvFileLock(paths.envPath, async () => {
    const current = await optionalFile(paths.envPath)
    if (revisionFor(current.content) !== expectedRevision)
      return { conflict: true }

    if (current.exists)
      await atomicWrite(paths.backupPath, current.content)

    await atomicWrite(paths.envPath, content)
    return { state: await readEnvironmentFile(options) }
  })
}

export async function updateEnvironmentEntries(
  updates: EnvironmentEntryUpdates,
  expectedRevision: string,
  options: EnvironmentFileOptions = {},
): Promise<{ state?: EnvironmentFileState, issues?: EnvironmentFileIssue[], conflict?: boolean }> {
  for (const key of Object.keys(updates)) {
    if (!ENV_KEY_PATTERN.test(key)) {
      return {
        issues: [{ line: 0, message: `${key} is not a valid environment key.` }],
      }
    }
  }

  const paths = resolvedPaths(options)
  return await withEnvFileLock(paths.envPath, async () => {
    const current = await optionalFile(paths.envPath)
    if (revisionFor(current.content) !== expectedRevision)
      return { conflict: true }

    const nextContent = applyEnvironmentEntries(current.content, updates)
    const issues = validateEnvironmentFile(nextContent)
    if (issues.length)
      return { issues }

    if (current.exists)
      await atomicWrite(paths.backupPath, current.content)

    await atomicWrite(paths.envPath, nextContent)
    return { state: await readEnvironmentFile(options) }
  })
}

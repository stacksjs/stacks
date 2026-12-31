/**
 * .env file parser
 * Parses .env files and handles encrypted values
 */

import { spawnSync } from 'node:child_process'
import { arch, hostname, platform, release, userInfo } from 'node:os'
import { basename, dirname } from 'node:path'
import { decryptValue } from './crypto'
import { splitEnvLines } from './env-lines'
import { inlineCommentIndex } from './inline-comment'
import { plaintextEnv } from './plaintext-env'

export interface ParseOptions {
  privateKey?: string
  processEnv?: Record<string, string>
}

export interface ParseResult {
  parsed: Record<string, string>
  errors: string[]
  /**
   * Keys holding encrypted values that could not be decrypted, either because
   * no private key was available or decryption failed. Callers can warn and
   * scrub stale ciphertext from process.env.
   */
  skippedEncrypted: string[]
}

/**
 * Parse a .env file content
 */
export function parse(src: string, options: ParseOptions = {}): ParseResult {
  return parseLayer(src, options, {})
}

function parseLayer(src: string, options: ParseOptions & { overload?: boolean }, previous: Record<string, string>): ParseResult {
  const parsed: Record<string, string> = {}
  const errors: string[] = []
  const skippedEncrypted: string[] = []
  const lines = splitEnvLines(src.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'))
  // Bun may preload ciphertext before this parser runs. It is not a usable
  // expansion source, including for references appearing before its assignment.
  // Successfully decrypted entries in `parsed` still override this snapshot.
  const processEnv = plaintextEnv(options.processEnv || process.env)

  for (const rawLine of lines) {
    const line = rawLine.trim()

    // Skip empty lines and comments
    if (!line || line.startsWith('#')) {
      continue
    }

    // Strip optional POSIX `export ` prefix
    const normalizedLine = line.replace(/^export\s+/, '')

    // Handle DOTENV_PUBLIC_KEY specially
    if (normalizedLine.startsWith('DOTENV_PUBLIC_KEY=')) {
      const match = normalizedLine.match(/^DOTENV_PUBLIC_KEY=["']?([^"'\n]+)["']?/)

      if (match && match[1] !== undefined) {
        parsed.DOTENV_PUBLIC_KEY = match[1]
      }
      continue
    }

    // Parse key=value
    const match = normalizedLine.match(/^([^=]+)=([\s\S]*)$/)
    if (!match || match[1] === undefined || match[2] === undefined) {
      continue
    }

    const key = match[1].trim()
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      continue
    }

    const raw = match[2]
    const comment = inlineCommentIndex(raw)
    let value = (comment < 0 ? raw : raw.slice(0, comment)).trim()
    let isSingleQuoted = false
    let wasDecrypted = false
    const ESCAPED_DOLLAR_SENTINEL = '\u0000__STACKS_ESC_DOLLAR__\u0000'

    // Handle quoted values vs unquoted inline `#` comments
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      value = value.slice(1, -1)
        .replace(/\\([\\nrt"$])/g, (_m, ch: string) => {
          if (ch === 'n') return '\n'
          if (ch === 'r') return '\r'
          if (ch === 't') return '\t'
          if (ch === '$') return ESCAPED_DOLLAR_SENTINEL

          return ch
        })
    }
    else if (value.startsWith(`'`) && value.endsWith(`'`) && value.length >= 2) {
      isSingleQuoted = true
      value = value.slice(1, -1)
    }

    // Handle encrypted values. Both prefixes are accepted:
    //   - `encrypted:<b64>` (verbose, mirrors dotenvx)
    //   - `enc:<b64>` (short alias for ergonomics in long .env files)
    // Without a privateKey the entry is SKIPPED entirely: injecting raw
    // ciphertext is never useful — every consumer treats it as a literal
    // string, so it fails config validation with opaque errors
    // (`expected integer, got string ("encrypted:...")`) or, worse,
    // silently connects to the wrong endpoint. Plaintext values are
    // unaffected, so dev workflows on plaintext .env files keep working.
    if (value.startsWith('encrypted:') || value.startsWith('enc:')) {
      if (!options.privateKey) {
        skippedEncrypted.push(key)
        continue
      }

      try {
        const normalized = value.startsWith('enc:')
          ? `encrypted:${value.slice(4)}`
          : value
        value = decryptValue(normalized, options.privateKey)
        wasDecrypted = true
      }
      catch (error) {
        errors.push(`Failed to decrypt ${key}: ${error instanceof Error ? error.message : 'Unknown error'}`)
        skippedEncrypted.push(key)
        continue
      }
    }

    // Never expand variables or commands inside decrypted secrets or
    // single-quoted literals (preserves `$2b$...` hashes and arbitrary tokens).
    // Run command substitution before variable expansion so expanded variable
    // values cannot trigger second-order command execution.
    if (!wasDecrypted && !isSingleQuoted) {
      value = expandCommands(value)

      if (value.includes('${')) {
        // Match the merge order both within this file and across layers.
        value = expandVariables(value, options.overload
          ? { ...processEnv, ...previous, ...parsed }
          : { ...processEnv, ...parsed, ...previous })
      }
    }

    if (value.includes(ESCAPED_DOLLAR_SENTINEL))
      value = value.replaceAll(ESCAPED_DOLLAR_SENTINEL, '$')

    parsed[key] = value
  }

  return { parsed, errors, skippedEncrypted }
}

/**
 * Expand variables in a value string
 * Supports: ${VAR}, ${VAR:-default}, ${VAR-default}, ${VAR:+alternate}, ${VAR+alternate}
 */
function expandVariables(value: string, env: Record<string, string | undefined>): string {
  const lookup = (name: string): string | undefined =>
    Object.hasOwn(env, name) ? env[name] : undefined

  // Match ${...} patterns, allowing one nested reference in a default or
  // alternate (`${A:-${B}}`). Stopping at the first `}` left `}` behind.
  return value.replace(/\$\{((?:[^{}]|\$\{[^{}]*\})+)\}/g, (match, expression: string) => {
    // Handle default value syntax: ${VAR:-default} or ${VAR-default}
    const defaultMatch = expression.match(/^([^:\-+]+)(:-|-)(.*)$/)

    if (defaultMatch) {
      const [, varName, operator, defaultValue] = defaultMatch
      const varValue = lookup(varName!)

      if (operator === ':-') {
        // Use default if unset or empty
        return varValue || expandVariables(defaultValue!, env)
      }
      else {
        // Use default if unset (empty is ok)
        return varValue !== undefined ? varValue : expandVariables(defaultValue!, env)
      }
    }

    // Handle alternate value syntax: ${VAR:+alternate} or ${VAR+alternate}
    const alternateMatch = expression.match(/^([^:\-+]+)(:?\+)(.*)$/)

    if (alternateMatch) {
      const [, varName, operator, alternateValue] = alternateMatch
      const varValue = lookup(varName!)

      if (operator === ':+') {
        // Use alternate if set and non-empty
        return varValue ? expandVariables(alternateValue!, env) : ''
      }
      else {
        // Use alternate if set (empty is ok)
        return varValue !== undefined ? expandVariables(alternateValue!, env) : ''
      }
    }

    // Simple variable expansion
    return lookup(expression) || ''
  })
}

/**
 * Expand command substitutions in a value string
 * Supports: $(command)
 *
 * Only a small set of safe commands are allowed to prevent
 * arbitrary code execution from tampered .env files.
 */
const ALLOWED_ENV_COMMANDS = new Set(['date', 'hostname', 'whoami', 'uname', 'pwd', 'echo', 'printf', 'basename', 'dirname'])

function splitCommand(command: string): string[] {
  const parts: string[] = []
  let current = ''
  let quote: '"' | '\'' | null = null
  let escaped = false

  for (const character of command.trim()) {
    if (escaped) {
      current += character
      escaped = false
      continue
    }

    if (character === '\\' && quote !== '\'') {
      escaped = true
      continue
    }

    if (quote) {
      if (character === quote)
        quote = null
      else
        current += character
      continue
    }

    if (character === '"' || character === '\'') {
      quote = character
      continue
    }

    if (/\s/.test(character)) {
      if (current) {
        parts.push(current)
        current = ''
      }
      continue
    }

    current += character
  }

  if (escaped || quote)
    throw new Error('Command substitution contains an unterminated escape or quote')

  if (current)
    parts.push(current)

  return parts
}

/**
 * Resolve simple allowlisted commands without starting a subprocess.
 *
 * This keeps environment loading portable in restricted runtimes, including
 * Bun's test runner, while complex command flags continue through spawnSync.
 */
function portableCommand(parts: string[]): string | undefined {
  const [executable, ...args] = parts
  const hasFlags = args.some(argument => argument.startsWith('-'))

  if (executable === 'echo' && !hasFlags)
    return args.join(' ')
  if (executable === 'printf' && args.length === 1 && !args[0]?.includes('%'))
    return args[0]
  if (executable === 'hostname' && args.length === 0)
    return hostname()
  if (executable === 'whoami' && args.length === 0)
    return userInfo().username
  if (executable === 'pwd' && args.length === 0)
    return process.cwd()
  if (executable === 'basename' && args.length === 1)
    return basename(args[0] ?? '')
  if (executable === 'dirname' && args.length === 1)
    return dirname(args[0] ?? '')

  if (executable === 'uname') {
    const flag = args[0] ?? '-s'
    if (args.length <= 1 && flag === '-m')
      return arch()
    if (args.length <= 1 && flag === '-r')
      return release()

    if (args.length <= 1 && flag === '-s') {
      const platformNames: Record<string, string> = {
        aix: 'AIX',
        android: 'Android',
        cygwin: 'CYGWIN',
        darwin: 'Darwin',
        freebsd: 'FreeBSD',
        haiku: 'Haiku',
        linux: 'Linux',
        netbsd: 'NetBSD',
        openbsd: 'OpenBSD',
        sunos: 'SunOS',
        win32: 'Windows_NT',
      }

      return platformNames[platform()] ?? platform()
    }
  }

  return undefined
}

function expandCommands(value: string): string {
  // Match $(command) patterns
  return value.replace(/\$\(([^)]+)\)/g, (_match, command) => {
    try {
      const parts = splitCommand(command)
      const executable = parts[0]

      if (!executable || !ALLOWED_ENV_COMMANDS.has(executable)) {
        console.warn(`[env] Blocked command substitution for disallowed command: ${executable}`)
        return ''
      }

      // GNU date's -f / --file flag (including combined short flags like -uf)
      // reads arbitrary files and echoes their lines in stderr; block before spawning.
      if (executable === 'date' && parts.slice(1).some(arg => /^-[^-]*f/.test(arg) || arg === '--file' || arg.startsWith('--file='))) {
        console.warn('[env] Blocked command substitution with file-reading flag for date')
        return ''
      }

      const portableResult = portableCommand(parts)
      if (portableResult !== undefined)
        return portableResult.trim()

      const result = spawnSync(executable, parts.slice(1), {
        encoding: 'utf8',
        env: process.env,
      })

      if (result.status === 0) {
        return result.stdout.trim()
      }

      const detail = result.stderr.trim()
      console.warn(`[env] Command substitution failed (exit code ${result.status ?? 'unknown'}): ${executable}${detail ? `: ${detail}` : ''}`)
    }
    catch (error) {
      console.warn(`[env] Command substitution error: ${error instanceof Error ? error.message : String(error)}`)
    }

    return ''
  })
}

/**
 * Load and parse multiple .env files
 */
export async function loadEnvFiles(
  files: string[],
  options: ParseOptions & { overload?: boolean } = {},
): Promise<ParseResult> {
  const allParsed: Record<string, string> = {}
  const allErrors: string[] = []
  const allSkipped: string[] = []

  for (const file of files) {
    try {
      const content = Bun.file(file)
      if (!content.size) {
        continue
      }

      const src = await content.text()
      const { parsed, errors, skippedEncrypted } = parseLayer(src, options, allParsed)

      allErrors.push(...errors)
      allSkipped.push(...skippedEncrypted)

      // Merge parsed values
      for (const [key, value] of Object.entries(parsed)) {
        // Skip if already set (unless overload is true)
        if (!options.overload && Object.hasOwn(allParsed, key)) {
          continue
        }

        allParsed[key] = value
      }
    }
    catch (error: unknown) {
      if ((error as { code?: unknown })?.code === 'ENOENT') {
        continue
      }

      allErrors.push(`Failed to read ${file}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return { parsed: allParsed, errors: allErrors, skippedEncrypted: allSkipped }
}

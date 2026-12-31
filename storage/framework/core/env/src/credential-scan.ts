import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { isEncryptedValue } from './encrypted-value'

export type CredentialLeakKind
  = | 'private-key-file'
    | 'plaintext-fixture'
    | 'pem-private-key'
    | 'dotenv-private-key'
    | 'update-private-key'
    | 'x25519-private-key'

export interface CredentialLeakFinding {
  /** Relative file path or logical stream name. Secret values are never carried. */
  source: string
  kind: CredentialLeakKind
  /** 1-based line number when a line match was found. */
  line?: number
}

export interface ScanTextOptions {
  /** Logical source label (for example `stdout`, `stderr`, or a relative file path). */
  source?: string
  /** Known plaintext fixture secrets that must never appear in logs or artifacts. */
  fixtureSecrets?: readonly string[]
}

export interface ScanDirectoryOptions {
  /** Known plaintext fixture secrets that must never appear in build artifacts. */
  fixtureSecrets?: readonly string[]
  /** Skip content scanning for files larger than this limit (bytes). Defaults to 4 MiB. */
  maxFileBytes?: number
}

const PRIVATE_KEY_FILE_PATTERN = /(?:^|\/)(?:\.env\.keys(?:\.[^/]+)?|id_(?:rsa|dsa|ecdsa|ed25519))$|\.(?:p8|p12|pfx|jks|keystore)$/i
const LOCAL_ENV_FILE_PATTERN = /(?:^|\/)\.env(?:\.local|\.[^/]+\.local)?$/

const PEM_PRIVATE_KEY_HEADER = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/
const DOTENV_PRIVATE_KEY_ASSIGNMENT = /\bDOTENV_PRIVATE_KEY(?:_[A-Z0-9_]+)?\s*=\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'&;\r\n]+))/
const X25519_PRIVATE_KEY_PATTERN = /\bx25519-private:[A-Za-z0-9_-]{8,}\b/
const ED25519_PRIVATE_KEY_PATTERN = /\bed25519-private:[A-Za-z0-9_-]{8,}\b/

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, '/')
}

/**
 * Whether a path names private decryption or signing key material that must
 * never be committed to Git or bundled into build artifacts.
 */
export function isPrivateKeyFilePath(filePath: string): boolean {
  return PRIVATE_KEY_FILE_PATTERN.test(normalizePath(filePath))
}

/**
 * Whether a path is local-only environment or private key material that must
 * be excluded from packaged app bundles and release artifacts.
 */
export function isExcludedBuildEnvPath(filePath: string): boolean {
  const normalized = normalizePath(filePath)
  return isPrivateKeyFilePath(normalized) || LOCAL_ENV_FILE_PATTERN.test(normalized)
}

/**
 * Return the sorted names of variables that still hold undecrypted dotenvx
 * ciphertext (`encrypted:` / `enc:`). Secret values and ciphertext are never returned.
 */
export function undecryptedEnvKeys(
  env: Record<string, string | undefined>,
  keys?: readonly string[],
): string[] {
  const scope = keys ?? Object.keys(env)
  const undecrypted: string[] = []

  for (const key of scope) {
    if (isEncryptedValue(env[key]))
      undecrypted.push(key)
  }

  return [...new Set(undecrypted)].sort()
}

/**
 * Fail fast when any required credential variable still holds undecrypted
 * ciphertext because the decryption private key was missing or invalid.
 */
export function assertNoUndecryptedEnvValues(
  env: Record<string, string | undefined>,
  keys: readonly string[],
  options: { context?: string, envName?: string } = {},
): void {
  const undecrypted = undecryptedEnvKeys(env, keys)
  if (undecrypted.length === 0)
    return

  const envName = (options.envName || env.NODE_ENV || env.APP_ENV || 'production').trim().toUpperCase()
  const keyVar = envName ? `DOTENV_PRIVATE_KEY_${envName}` : 'DOTENV_PRIVATE_KEY'
  const prefix = options.context ? `${options.context}: ` : ''
  throw new Error(
    `${prefix}${undecrypted.join(', ')} ${undecrypted.length === 1 ? 'is' : 'are'} still encrypted (missing or wrong ${keyVar} / DOTENV_PRIVATE_KEY). Decrypt the environment before running this step.`,
  )
}

function isRedactedPlaceholder(value: string): boolean {
  const trimmed = value.trim()
  return trimmed === '[REDACTED]' || trimmed === 'REDACTED' || /^\*{3,}$/.test(trimmed)
}

function fixtureVariants(secrets: readonly string[] | undefined): string[] {
  if (!secrets?.length)
    return []

  const variants = new Set<string>()

  for (const secret of secrets) {
    const trimmed = secret.trim()
    if (trimmed.length < 6)
      continue

    variants.add(trimmed)
    const escaped = trimmed.replace(/\r?\n/g, '\\n')
    if (escaped !== trimmed)
      variants.add(escaped)
    // Also check individual non-header lines of multi-line PEM fixtures so
    // a partially logged key body is still caught.
    if (trimmed.includes('\n')) {
      for (const part of trimmed.split(/\r?\n/)) {
        const line = part.trim()
        if (line.length >= 16 && !line.startsWith('-----BEGIN ') && !line.startsWith('-----END '))
          variants.add(line)
      }
    }
  }

  return [...variants]
}

/**
 * Scan log text, command output, or file contents for leaked private key
 * material or plaintext fixture secrets.
 *
 * Returns only source labels, line numbers, and leak kinds — never secret values.
 */
export function scanTextForLeakedCredentials(
  text: string,
  options: ScanTextOptions = {},
): CredentialLeakFinding[] {
  const source = options.source ?? 'text'
  const variants = fixtureVariants(options.fixtureSecrets)
  const findings: CredentialLeakFinding[] = []
  const lines = text.split(/\r?\n/)

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const lineNumber = i + 1

    if (PEM_PRIVATE_KEY_HEADER.test(line))
      findings.push({ source, kind: 'pem-private-key', line: lineNumber })

    const dotenvMatch = DOTENV_PRIVATE_KEY_ASSIGNMENT.exec(line)

    if (dotenvMatch) {
      const assigned = dotenvMatch[1] ?? dotenvMatch[2] ?? dotenvMatch[3] ?? ''
      if (assigned && !isRedactedPlaceholder(assigned))
        findings.push({ source, kind: 'dotenv-private-key', line: lineNumber })
    }

    if (X25519_PRIVATE_KEY_PATTERN.test(line))
      findings.push({ source, kind: 'x25519-private-key', line: lineNumber })

    if (ED25519_PRIVATE_KEY_PATTERN.test(line))
      findings.push({ source, kind: 'update-private-key', line: lineNumber })

    if (variants.some(secret => line.includes(secret)))
      findings.push({ source, kind: 'plaintext-fixture', line: lineNumber })
  }

  // Catch multi-line fixtures whose body spans lines when no single line matched.
  if (variants.length > 0 && !findings.some(f => f.kind === 'plaintext-fixture')) {
    if (variants.some(secret => secret.includes('\n') && text.includes(secret)))
      findings.push({ source, kind: 'plaintext-fixture' })
  }

  return findings
}

/**
 * Recursively scan a build or artifact directory for forbidden private key
 * files and plaintext credential leaks. Never follows symlinks and never
 * returns secret values.
 */
export function scanDirectoryForLeakedCredentials(
  rootDir: string,
  options: ScanDirectoryOptions = {},
): CredentialLeakFinding[] {
  if (!existsSync(rootDir))
    return []

  const maxFileBytes = options.maxFileBytes ?? 4 * 1024 * 1024
  const findings: CredentialLeakFinding[] = []

  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink())
        continue

      const fullPath = join(dir, entry.name)
      const rel = normalizePath(relative(rootDir, fullPath))

      if (entry.isDirectory()) {
        walk(fullPath)
        continue
      }

      if (!entry.isFile())
        continue

      if (isPrivateKeyFilePath(rel))
        findings.push({ source: rel, kind: 'private-key-file' })

      const size = statSync(fullPath).size
      if (size > maxFileBytes)
        continue

      const content = readFileSync(fullPath, 'utf8')
      findings.push(...scanTextForLeakedCredentials(content, {
        source: rel,
        fixtureSecrets: options.fixtureSecrets,
      }))
    }
  }

  walk(rootDir)
  return findings
}

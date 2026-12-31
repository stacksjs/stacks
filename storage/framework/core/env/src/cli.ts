/**
 * CLI commands for .env encryption/decryption
 */

import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { decryptValue, encryptValue, generateKeypair, publicKeyMatchesPrivateKey } from './crypto'
import { isEncryptedValue } from './encrypted-value'
import { environmentFileName } from './environment-names'
import { splitEnvLines } from './env-lines'
import { inlineCommentIndex } from './inline-comment'
import { parse } from './parser'
import { containsVariableReference, isPureVariableReference } from './variable-reference'

function escapeEnvDoubleQuoted(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
}

export interface EncryptOptions {
  file?: string
  keysFile?: string
  key?: string // Specific key to encrypt
  excludeKey?: string // Key pattern to exclude
  stdout?: boolean
  cwd?: string
}

export interface EncryptResult {
  success: boolean
  output?: string
  error?: string
  /**
   * Warning text for stderr when encrypted values contain `${...}` references
   * that `parse()` will not expand after decryption.
   */
  notice?: string
}

export interface DecryptOptions {
  file?: string
  keysFile?: string
  key?: string // Specific key to decrypt
  stdout?: boolean
  cwd?: string
}

export interface SetOptions {
  file?: string
  keysFile?: string
  plain?: boolean // Don't encrypt the value
  cwd?: string
}

export interface SetResult {
  success: boolean
  output?: string
  error?: string
  /**
   * Warning text for stderr when an encrypted value contains `${...}`
   * references that `parse()` will not expand after decryption.
   */
  notice?: string
}

export interface GetOptions {
  file?: string
  keysFile?: string
  all?: boolean
  format?: 'json' | 'shell' | 'eval'
  prettyPrint?: boolean
  cwd?: string
}

/** Replace key material atomically without exposing it through the process umask. */
function writePrivateKeys(path: string, content: string | Buffer): void {
  const temporary = resolve(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)

  try {
    writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    chmodSync(temporary, 0o600)
    renameSync(temporary, path)
  }
  finally {
    rmSync(temporary, { force: true })
  }
}

/**
 * Decide which env file a command should act on.
 *
 * `buddy` carries a global `--env <environment>` flag, and reaching for it is
 * the obvious way to say "this secret belongs to production". The env commands
 * only ever read `-f/--file` though, so `buddy env:set KEY value --env
 * production` wrote to `.env` — accepted, no warning, wrong file. The value
 * then sat in the development env encrypted against a production key nobody
 * holds locally, which surfaces much later as a decryption warning rather than
 * as the mis-targeted write it actually was.
 *
 * `--file` still wins when given, since it names a path outright. `development`
 * (and an unset environment) keeps the plain `.env` convention, and returns the
 * empty string so callers fall through to their own defaults unchanged.
 *
 * `stage` and `staging` reach the same file, whichever of the two exists: a
 * deploy reads that one, so a value set in the other would never arrive.
 */
export function resolveEnvFile(file?: string, environment?: string, directory: string = process.cwd()): string {
  if (file)
    return file

  const name = String(environment ?? '').trim()
  if (!name || name === 'development' || name === 'dev' || name === 'local')
    return ''

  // Environments name files, so anything that could escape the project root or
  // name a different file entirely is not an environment.
  if (!/^[\w.-]+$/.test(name))
    return ''

  return environmentFileName(name, directory)
}

/**
 * Whether `--key` / `--exclude-key` select this variable.
 *
 * Shared so `env:rotate --dry-run` counts exactly the values a real rotation
 * would re-encrypt, rather than a second opinion that can drift from it.
 */
function inEncryptScope(key: string, options: Pick<EncryptOptions, 'key' | 'excludeKey'>): boolean {
  return (!options.key || key.includes(options.key)) && (!options.excludeKey || !key.includes(options.excludeKey))
}

interface DecodedAssignmentValue {
  value: string
  isSingleQuoted: boolean
  isPureReference: boolean
  containsReference: boolean
}

const ESCAPED_DOLLAR_SENTINEL = '\u0000__STACKS_ESC_DOLLAR__\u0000'

/**
 * Decode an assignment's right-hand side using the same quote, inline-comment,
 * and `\$`-escape rules as `parser.ts`, so encryption can distinguish real
 * variable references (`"${APP_NAME}"`, `${APP_NAME}`) from literal strings
 * (`'${APP_NAME}'`, `"\${APP_NAME}"`).
 */
function decodeEnvAssignmentValue(raw: string): DecodedAssignmentValue {
  const comment = inlineCommentIndex(raw)
  let rawValue = (comment < 0 ? raw : raw.slice(0, comment)).trim()
  let isSingleQuoted = false

  if (rawValue.startsWith('"') && rawValue.endsWith('"') && rawValue.length >= 2) {
    rawValue = rawValue.slice(1, -1).replace(/\\([\\nrt"$])/g, (_m, ch: string) => {
      if (ch === 'n') return '\n'
      if (ch === 'r') return '\r'
      if (ch === 't') return '\t'
      if (ch === '$') return ESCAPED_DOLLAR_SENTINEL

      return ch
    })
  }
  else if (rawValue.startsWith(`'`) && rawValue.endsWith(`'`) && rawValue.length >= 2) {
    isSingleQuoted = true
    rawValue = rawValue.slice(1, -1)
  }

  const isPureReference = !isSingleQuoted && isPureVariableReference(rawValue)
  const containsReference = !isSingleQuoted && containsVariableReference(rawValue)
  const value = rawValue.includes(ESCAPED_DOLLAR_SENTINEL)
    ? rawValue.replaceAll(ESCAPED_DOLLAR_SENTINEL, '$')
    : rawValue

  return { value, isSingleQuoted, isPureReference, containsReference }
}

/**
 * Whether a parsed assignment should be encrypted.
 *
 * Shared between `encryptableKeys()` and `encryptedEnvContent()` so dry-run
 * counts and actual encryption/rotation never disagree. Pure variable
 * references hold no secret of their own and stay unencrypted so `parse()` can
 * expand them against decrypted values (stacksjs/stacks#3726).
 */
function shouldEncryptAssignment(
  key: string,
  decoded: DecodedAssignmentValue,
  options: Pick<EncryptOptions, 'key' | 'excludeKey'>,
): boolean {
  return inEncryptScope(key, options) && !isEncryptedValue(decoded.value) && !decoded.isPureReference
}

/** Format a key-name-only warning for encrypted values containing `${...}`. */
function unexpandedReferenceNotice(keys: readonly string[], viaSet = false): string | undefined {
  if (keys.length === 0)
    return undefined

  const uniqueKeys = [...new Set(keys)]
  const noun = uniqueKeys.length === 1 ? 'Encrypted value contains' : 'Encrypted values contain'
  const hint = viaSet
    ? 'Decrypted values are always treated as literals. Use a literal value, a pure ${VAR} reference, or --plain.'
    : 'Decrypted values are always treated as literals. Use a literal value, a pure ${VAR} reference, or --exclude-key.'

  return [
    `⚠ ${noun} variable references that will not be expanded when loaded: ${uniqueKeys.join(', ')}`,
    `  ${hint}`,
  ].join('\n')
}

/** The variables in a decrypted env body that an encrypt pass would rewrite. */
function encryptableKeys(envContent: string, options: Pick<EncryptOptions, 'key' | 'excludeKey'>): string[] {
  const keys: string[] = []

  for (const line of splitEnvLines(envContent)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    if (trimmed.startsWith('DOTENV_PUBLIC_KEY')) continue

    const match = trimmed.match(/^([^=]+)=([\s\S]*)$/)
    if (!match || match[1] === undefined || match[2] === undefined) continue

    const key = match[1].trim()
    const decoded = decodeEnvAssignmentValue(match[2])
    if (shouldEncryptAssignment(key, decoded, options)) keys.push(key)
  }

  return keys
}

function encryptedEnvContent(
  envContent: string,
  publicKey: string,
  publicKeyName: string,
  options: Pick<EncryptOptions, 'key' | 'excludeKey'>,
): { content: string, unexpandedReferenceKeys: string[] } {
  const encryptedLines: string[] = [
    '#/-------------------[DOTENV_PUBLIC_KEY]--------------------/',
    '#/       versioned X25519 encryption for .env files         /',
    '#/       [how it works](https://stacksjs.com/encryption)   /',
    '#/----------------------------------------------------------/',
    `${publicKeyName}="${publicKey}"`,
    '',
  ]
  const unexpandedReferenceKeys: string[] = []

  // Encrypting is not a one-time act: `env:set` re-encrypts, and so does every
  // deploy. Anything this function ADDS has to be removed from its own output
  // first, or the file grows a little on each pass — the header stacked up once
  // per run, and a blank line after it every time on top of that.
  let seenBody = false

  for (const line of splitEnvLines(envContent)) {
    const trimmed = line.trim()
    if (trimmed.startsWith('#/')) continue
    if (trimmed.startsWith('DOTENV_PUBLIC_KEY')) continue
    // The blank the header block already ends with.
    if (!trimmed && !seenBody) continue

    if (!trimmed || trimmed.startsWith('#')) {
      seenBody = true
      encryptedLines.push(line)
      continue
    }

    seenBody = true
    const match = trimmed.match(/^([^=]+)=([\s\S]*)$/)

    if (!match || match[1] === undefined || match[2] === undefined) {
      encryptedLines.push(line)
      continue
    }

    const key = match[1].trim()
    const decoded = decodeEnvAssignmentValue(match[2])
    let value = decoded.value

    if (shouldEncryptAssignment(key, decoded, options)) {
      if (decoded.containsReference)
        unexpandedReferenceKeys.push(key)
      value = encryptValue(value, publicKey)
    }

    encryptedLines.push(`${key}="${escapeEnvDoubleQuoted(value)}"`)
  }
  return { content: encryptedLines.join('\n'), unexpandedReferenceKeys }
}

/**
 * The key names an env file's keypair is stored under: `.env.production` →
 * `DOTENV_{PUBLIC,PRIVATE}_KEY_PRODUCTION`, plain `.env` → the unsuffixed pair.
 *
 * One helper because it was two, and they disagreed. The keys file was written
 * from the basename (`.env` → no suffix, `secrets/.env.production` →
 * `_PRODUCTION`), while the header written INTO the encrypted file was derived
 * from the raw option (`.env` → `_.ENV`, a path → `_SECRETS/.ENV.PRODUCTION`).
 * A file encrypted that way names a public key that does not exist in
 * `.env.keys`, so nothing can find the private half and every value in it is
 * lost — and only for callers who passed `--file` explicitly, which is why it
 * survived: the default path agreed with itself.
 */
export function envKeyNames(file?: string): { publicKeyName: string, privateKeyName: string } {
  const baseName = (file || '.env').split('/').pop() || ''
  const suffix = baseName.replace(/^\.env\./, '').replace(/^\.env$/, '').toUpperCase()

  return {
    publicKeyName: suffix ? `DOTENV_PUBLIC_KEY_${suffix}` : 'DOTENV_PUBLIC_KEY',
    privateKeyName: suffix ? `DOTENV_PRIVATE_KEY_${suffix}` : 'DOTENV_PRIVATE_KEY',
  }
}

/**
 * The public key an env file's existing ciphertext was encrypted under.
 *
 * Encrypting needs only the PUBLIC half, and an encrypted env file already
 * carries it on its `DOTENV_PUBLIC_KEY*` line. Resolving the keypair from
 * `.env.keys` instead is what let one file end up holding two generations at
 * once (stacksjs/stacks#2348):
 *
 *   `.env.keys` is gitignored, so on a CI runner it does not exist. The private
 *   key arrives as `DOTENV_PRIVATE_KEY_<ENV>` in the environment, which this
 *   path never consulted. A file with any plaintext line therefore got a
 *   BRAND NEW keypair, its four plaintext values encrypted under generation 2,
 *   its public-key line replaced with generation 2's, and a fresh `.env.keys`
 *   written. The thirty-three values already encrypted under generation 1 were
 *   left behind, decryptable by a key the file no longer names.
 *
 * Reusing the file's own public key makes that structurally impossible: every
 * value in the file stays under one key, and the operator's existing private
 * key keeps working.
 *
 * Only reused when the file actually holds ciphertext. A scaffolded file can
 * ship a demo `DOTENV_PUBLIC_KEY` whose private half was never generated, and
 * encrypting real secrets under that would make them permanently unreadable.
 * With no ciphertext there is nothing to stay consistent with, so a fresh
 * keypair is both safe and correct.
 */
/**
 * Every public-key name a file may legitimately declare, in preference order.
 *
 * `dotenvx` accepts both the suffixed `DOTENV_PUBLIC_KEY_<ENV>` and the plain
 * `DOTENV_PUBLIC_KEY`, and real projects use the plain form. Looking only for
 * the suffixed name meant a file declaring the plain one appeared to have no
 * key at all, so a fresh keypair was generated, a SECOND declaration was
 * prepended, and every value already encrypted under the original key was
 * stranded (stacksjs/stacks#2489).
 */
export function envPublicKeyNames(file?: string): string[] {
  const { publicKeyName } = envKeyNames(file)
  return publicKeyName === 'DOTENV_PUBLIC_KEY' ? [publicKeyName] : [publicKeyName, 'DOTENV_PUBLIC_KEY']
}

/** Likewise for the private half. */
export function envPrivateKeyNames(file?: string): string[] {
  const { privateKeyName } = envKeyNames(file)
  return privateKeyName === 'DOTENV_PRIVATE_KEY' ? [privateKeyName] : [privateKeyName, 'DOTENV_PRIVATE_KEY']
}

/**
 * Resolve a CLI/file operation's private key. Scoped keys precede generic
 * fallbacks; the keys file precedes the process within each scope. Runtime
 * process overrides use their separate cached resolvePrivateKey policy.
 */
export function resolveEnvPrivateKey(options: { file?: string, keysFile?: string, cwd?: string } = {}): string | undefined {
  const keysPath = resolve(options.cwd || process.cwd(), options.keysFile || '.env.keys')
  const keys = existsSync(keysPath) ? parse(readFileSync(keysPath, 'utf8')).parsed : {}

  for (const name of envPrivateKeyNames(options.file)) {
    const value = keys[name] || process.env[name]
    if (value) return value
  }

  return undefined
}

/**
 * The keypair a project already keeps for this env file, when both halves can
 * be found and are proven to be one pair: the public half in the keys file or
 * the environment, the private half likewise. Scoped names before the plain
 * ones, and a public key is only paired with the private key of its own scope.
 */
export function existingEnvKeypair(keysPath: string, file?: string): { name: string, publicKey: string } | undefined {
  const keys = existsSync(keysPath) ? parse(readFileSync(keysPath, 'utf8')).parsed : {}
  const publicNames = envPublicKeyNames(file)
  const privateNames = envPrivateKeyNames(file)

  for (let i = 0; i < publicNames.length; i++) {
    const name = publicNames[i]!
    const publicKey = keys[name] || process.env[name]
    const privateKey = keys[privateNames[i]!] || process.env[privateNames[i]!]
    if (publicKey && privateKey && publicKeyMatchesPrivateKey(publicKey, privateKey))
      return { name, publicKey }
  }

  return undefined
}

/** A readable old value does not prove that its public header names that key. */
function assertMatchingPrivateKey(publicKey: string, keysPath: string, file?: string): void {
  const privateKey = resolveEnvPrivateKey({ file, keysFile: keysPath })
  // Public-only encryption remains supported. When a private half is present,
  // refuse a mismatch before writing ciphertext that this operator cannot read.
  if (privateKey && !publicKeyMatchesPrivateKey(publicKey, privateKey))
    throw new Error('Encryption public key does not match the configured private key. Restore the matching keypair or run buddy env:rotate before writing encrypted values.')
}

/**
 * Does this file already hold ciphertext, under any key name?
 *
 * The witness that makes rotation unsafe. If ANY value is encrypted, some key
 * out there decrypts it, and generating a new one strands those values whether
 * or not we recognise the name their public key was declared under. Deliberately
 * name-agnostic: the name is exactly what the previous guards got wrong.
 */
export function envHasCiphertext(envContent: string): boolean {
  for (const line of splitEnvLines(envContent)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#'))
      continue

    const match = trimmed.match(/^([^=]+)=([\s\S]*)$/)
    if (!match?.[1] || match[2] === undefined)
      continue

    const value = match[2].trim().replace(/^["']|["']$/g, '')
    if (value.startsWith('encrypted:') || value.startsWith('enc:'))
      return true
  }

  return false
}

/**
 * The public key an env file declares, whichever accepted name it uses, plus
 * that name so callers write back to the same line instead of adding a second.
 */
export function declaredEnvPublicKey(envContent: string, file?: string): { name: string, key: string } | undefined {
  const names = envPublicKeyNames(file)

  for (const line of splitEnvLines(envContent)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#'))
      continue

    const match = trimmed.match(/^([^=]+)=["']?([^"'\n]+)["']?/)
    if (!match?.[1] || !match[2])
      continue

    const key = match[1].trim()
    if (names.includes(key))
      return { name: key, key: match[2] }
  }

  return undefined
}

export function reusableEnvPublicKey(envContent: string, publicKeyName: string): string | undefined {
  let publicKey: string | undefined
  let hasCiphertext = false

  for (const line of splitEnvLines(envContent)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#'))
      continue

    const match = trimmed.match(/^([^=]+)=([\s\S]*)$/)
    if (!match?.[1] || match[2] === undefined)
      continue

    const key = match[1].trim()
    const value = match[2].trim().replace(/^["']|["']$/g, '')

    if (key === publicKeyName)
      publicKey = value
    else if (value.startsWith('encrypted:') || value.startsWith('enc:'))
      hasCiphertext = true
  }

  return publicKey && hasCiphertext ? publicKey : undefined
}

/**
 * Encrypt .env file
 */
export function encryptEnv(options: EncryptOptions = {}): EncryptResult {
  const cwd = options.cwd || process.cwd()
  const envPath = resolve(cwd, options.file || '.env')
  const keysPath = options.keysFile
    ? resolve(cwd, options.keysFile)
    : resolve(dirname(envPath), '.env.keys')

  if (!existsSync(envPath)) {
    return { success: false, error: `File not found: ${envPath}` }
  }

  try {
    if (existsSync(keysPath)) chmodSync(keysPath, 0o600)
    // Load or generate keys
    let publicKey: string
    let privateKey: string

    // The file's own public key wins whenever the file already holds ciphertext,
    // regardless of whether it was declared as `DOTENV_PUBLIC_KEY` or
    // `DOTENV_PUBLIC_KEY_<ENV>`. This prevents stranding existing ciphertext
    // under an older key generation.
    const rawEnvContent = readFileSync(envPath, 'utf-8')
    const existingPublicKey = envHasCiphertext(rawEnvContent)
      ? (declaredEnvPublicKey(rawEnvContent, options.file)?.key ?? reusableEnvPublicKey(rawEnvContent, envKeyNames(options.file).publicKeyName))
      : undefined

    if (existingPublicKey) {
      // Deliberately no write to `.env.keys`: we hold only the public half, and
      // inventing a private key to sit beside it would be a lie on disk.
      publicKey = existingPublicKey
    }
    else if (existsSync(keysPath)) {
      const keysContent = readFileSync(keysPath, 'utf-8')
      const { parsed } = parse(keysContent)

      const { publicKeyName, privateKeyName } = envKeyNames(options.file)

      publicKey = parsed[publicKeyName] || ''
      privateKey = parsed[privateKeyName] || ''

      if (!publicKey || !privateKey) {
        // Generate new keypair
        const keypair = generateKeypair()
        publicKey = keypair.publicKey
        privateKey = keypair.privateKey

        // Append to keys file
        const newKeys = `\n${publicKeyName}="${publicKey}"\n${privateKeyName}="${privateKey}"\n`
        writePrivateKeys(keysPath, keysContent + newKeys)
      }
    }
    else {
      // Generate new keypair
      const keypair = generateKeypair()
      publicKey = keypair.publicKey
      privateKey = keypair.privateKey

      // Create keys file
      const { publicKeyName, privateKeyName } = envKeyNames(options.file)

      const keysContent = `# .env.keys - Keep this file secure and never commit to source control\n${publicKeyName}="${publicKey}"\n${privateKeyName}="${privateKey}"\n`
      writePrivateKeys(keysPath, keysContent)
    }

    assertMatchingPrivateKey(publicKey, keysPath, options.file)
    const envContent = readFileSync(envPath, 'utf-8')
    // The SAME name the keypair was stored under above — see envKeyNames.
    const { content: output, unexpandedReferenceKeys } = encryptedEnvContent(envContent, publicKey, envKeyNames(options.file).publicKeyName, options)
    const notice = unexpandedReferenceNotice(unexpandedReferenceKeys)

    if (options.stdout) {
      return {
        success: true,
        output,
        ...(notice ? { notice } : {}),
      }
    }

    // Write encrypted content back to file
    writeFileSync(envPath, output, 'utf-8')

    return {
      success: true,
      output: `✔ encrypted (${options.file || '.env'})\n✔ key added to ${options.keysFile || '.env.keys'}`,
      ...(notice ? { notice } : {}),
    }
  }
  catch (error) {
    return {
      success: false,
      error: `Failed to encrypt: ${error instanceof Error ? error.message : 'Unknown error'}`,
    }
  }
}

/**
 * Decrypt .env file
 */
export function decryptEnv(options: DecryptOptions = {}): { success: boolean, output?: string, error?: string } {
  const cwd = options.cwd || process.cwd()
  const envPath = resolve(cwd, options.file || '.env')
  const keysPath = resolve(cwd, options.keysFile || '.env.keys')

  if (!existsSync(envPath)) {
    return { success: false, error: `File not found: ${envPath}` }
  }

  if (options.keysFile && !existsSync(keysPath)) {
    return { success: false, error: `Keys file not found: ${keysPath}` }
  }

  try {
    // Load private key from .env.keys or environment variables
    const envFileName = options.file || '.env'
    const baseName = envFileName.split('/').pop() || ''
    const env = baseName.replace(/^\.env\./, '').replace(/^\.env$/, '').toUpperCase()
    const privateKeyName = env ? `DOTENV_PRIVATE_KEY_${env}` : 'DOTENV_PRIVATE_KEY'

    const keys = existsSync(keysPath) ? parse(readFileSync(keysPath, 'utf-8')).parsed : {}
    const privateKey = keys[privateKeyName] || resolveEnvPrivateKey({
      file: options.file,
      keysFile: options.keysFile,
      cwd,
    })

    if (!privateKey) {
      if (!existsSync(keysPath))
        return { success: false, error: `Keys file not found: ${keysPath}` }

      return { success: false, error: `Private key not found: ${privateKeyName}` }
    }

    // Older production files could be encrypted partly with the unsuffixed
    // project key and partly with the environment-specific key. Keep both
    // candidates available so `env:rotate` can migrate that mixed file into
    // one current keypair without ever writing its plaintext to disk.
    const privateKeys = [privateKey]
    const fallbackKey = keys.DOTENV_PRIVATE_KEY || process.env.DOTENV_PRIVATE_KEY
    if (privateKeyName !== 'DOTENV_PRIVATE_KEY' && fallbackKey && fallbackKey !== privateKey)
      privateKeys.push(fallbackKey)

    // Load and decrypt .env file
    const envContent = readFileSync(envPath, 'utf-8')
    const lines = splitEnvLines(envContent)
    const decryptedLines: string[] = []

    for (const line of lines) {
      const trimmed = line.trim()

      // Keep comments and empty lines
      if (!trimmed || trimmed.startsWith('#')) {
        decryptedLines.push(line)
        continue
      }

      // Skip public key lines
      if (trimmed.startsWith('DOTENV_PUBLIC_KEY')) {
        continue
      }

      // Parse key=value
      const match = trimmed.match(/^([^=]+)=([\s\S]*)$/)

      if (!match || match[1] === undefined || match[2] === undefined) {
        decryptedLines.push(line)
        continue
      }

      const key = match[1].trim()
      let value = match[2].trim()

      // Remove quotes if present
      if ((value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith(`'`) && value.endsWith(`'`))) {
        value = value.slice(1, -1)
      }

      // Check if key should be decrypted (supports both encrypted: and enc: prefixes)
      let shouldDecrypt = isEncryptedValue(value)

      if (options.key && !key.includes(options.key)) {
        shouldDecrypt = false
      }

      // A value that is not decrypted is not rewritten: escaping it again
      // turned the `\\n` of a plain value into a literal backslash and n.
      if (!shouldDecrypt) {
        decryptedLines.push(line)
        continue
      }

      if (shouldDecrypt) {
        const normalized = value.startsWith('enc:') ? `encrypted:${value.slice(4)}` : value
        let decrypted: string | undefined
        let lastError: unknown

        for (const candidate of privateKeys) {
          try {
            decrypted = decryptValue(normalized, candidate)
            break
          }
          catch (error) {
            lastError = error
          }
        }

        if (decrypted === undefined)
          throw lastError instanceof Error ? lastError : new Error(`Unable to decrypt ${key}`)

        value = decrypted
      }

      decryptedLines.push(`${key}="${escapeEnvDoubleQuoted(value)}"`)
    }

    const output = decryptedLines.join('\n')

    if (options.stdout) {
      return { success: true, output }
    }

    // Write decrypted content back to file
    writeFileSync(envPath, output, 'utf-8')

    return {
      success: true,
      output: `✔ decrypted (${options.file || '.env'})`,
    }
  }
  catch (error) {
    return {
      success: false,
      error: `Failed to decrypt: ${error instanceof Error ? error.message : 'Unknown error'}`,
    }
  }
}

/**
 * Set an environment variable
 */
export function setEnv(
  key: string,
  value: string,
  options: SetOptions = {},
): SetResult {
  const cwd = options.cwd || process.cwd()
  const envPath = resolve(cwd, options.file || '.env')
  /*
   * Beside the env file, not beside the process.
   *
   * This resolved against the CWD, so `env:set --file ../other/.env` wrote its
   * keys into whatever directory you happened to be standing in - landing on
   * that project's own `.env.keys` and replacing the private halves for every
   * value it had already encrypted, while reporting success
   * (stacksjs/stacks#2489).
   */
  const keysPath = options.keysFile
    ? resolve(cwd, options.keysFile)
    : resolve(dirname(envPath), '.env.keys')

  try {
    const isPureReference = !options.plain && isPureVariableReference(value)
    const skipEncryption = Boolean(options.plain) || isPureReference
    if (!skipEncryption && existsSync(keysPath)) chmodSync(keysPath, 0o600)
    let content = ''

    if (existsSync(envPath)) {
      content = readFileSync(envPath, 'utf-8')
    }

    const lines = splitEnvLines(content)
    let found = false
    let publicKey: string | undefined

    // Extract environment name from file path (basename only), matching the
    // naming scheme encryptEnv/decryptEnv use (e.g. `.env.production` ->
    // `DOTENV_PUBLIC_KEY_PRODUCTION`), so we look for the right key line
    // instead of only ever matching the bare, unsuffixed `DOTENV_PUBLIC_KEY=`.
    const envFileName = options.file || '.env'
    const baseName = envFileName.split('/').pop() || ''
    const env = baseName.replace(/^\.env\./, '').replace(/^\.env$/, '').toUpperCase()
    const publicKeyName = env ? `DOTENV_PUBLIC_KEY_${env}` : 'DOTENV_PUBLIC_KEY'
    const privateKeyName = env ? `DOTENV_PRIVATE_KEY_${env}` : 'DOTENV_PRIVATE_KEY'

    // The key the file actually declares, under EITHER accepted name, and the
    // name it used - so the write below updates that line instead of adding a
    // second declaration beside it (stacksjs/stacks#2489).
    const declared = declaredEnvPublicKey(content, options.file)
    const declaredName = declared?.name ?? publicKeyName
    publicKey = declared?.key

    // A public key found in the .env file is only usable if its matching
    // private key is actually saved in the keys file. Reusing a public key
    // whose private key was never generated/saved (e.g. a scaffolded .env
    // that ships a demo DOTENV_PUBLIC_KEY with no .env.keys, or a lost
    // .env.keys) would silently encrypt the value with a key nobody can
    // ever decrypt again.
    if (publicKey) {
      let hasMatchingPrivateKey = false

      if (existsSync(keysPath)) {
        const keysContent = readFileSync(keysPath, 'utf-8')
        const { parsed: keys } = parse(keysContent)
        // Either accepted name, matching the public half.
        hasMatchingPrivateKey = envPrivateKeyNames(options.file).some(name => Boolean(keys[name]))
      }

      // Missing locally is not the same as missing. `.env.keys` is gitignored,
      // so it is absent on every CI runner, where the private key arrives as
      // `DOTENV_PRIVATE_KEY_<ENV>` in the environment instead. Discarding the
      // file's public key on that evidence regenerates a keypair and leaves the
      // file holding two generations, which is exactly the state that made 33
      // committed values undecryptable in stacksjs/stacks#2348.
      //
      // So the file's own ciphertext is the better witness: if there is any,
      // this public key is the one the rest of the file already uses and it has
      // to stay. Only when the file carries no ciphertext, and no private key is
      // reachable either way, is a fresh keypair the safe answer.
      const privateKeyInEnv = envPrivateKeyNames(options.file).some(name => Boolean(process.env[name]))

      if (!hasMatchingPrivateKey && !privateKeyInEnv && !envHasCiphertext(content)) {
        publicKey = undefined
      }
    }

    /*
     * Never rotate a key for a file that already holds ciphertext.
     *
     * This is the invariant stacksjs/stacks#2348 wanted and #2489 showed was
     * still reachable. If any value in the file is encrypted, some key decrypts
     * it; generating a new one re-encrypts nothing and silently strands every
     * one of them. Failing here is the only honest option, because there is no
     * way to proceed that keeps them readable.
     *
     * A round-trip check on the value being written would NOT catch this: the
     * new value encrypts and decrypts perfectly under the new key. It is the
     * OTHER values that die.
     */
    if (!skipEncryption && !publicKey && envHasCiphertext(content)) {
      return {
        success: false,
        error: `${options.file || '.env'} already contains encrypted values, but no key that can be used to add another was found.\n`
          + `Generating one would leave every existing encrypted value unreadable.\n`
          + `Provide the private key as ${envPrivateKeyNames(options.file)[0]} in the environment, restore ${keysPath}, `
          + `or use --plain to write this value unencrypted.`,
      }
    }

    // Put the key's declaration at the top of the file, as its only one.
    const declarePublicKey = (name: string, key: string): void => {
      // Drop any stale/orphaned public key line(s) for this file before
      // adding the fresh one, so repeated regeneration can't pile up
      // duplicate DOTENV_PUBLIC_KEY* lines. BOTH accepted names, or a file
      // declaring the plain form ends up with two declarations naming
      // different keys (stacksjs/stacks#2489).
      const staleNames = envPublicKeyNames(options.file)

      for (let i = lines.length - 1; i >= 0; i--) {
        const lineEntry = lines[i]
        if (lineEntry !== undefined && staleNames.some(stale => lineEntry.trim().startsWith(`${stale}=`)))
          lines.splice(i, 1)
      }

      lines.unshift(`${name}="${key}"`)
    }

    /*
     * A file that names no key is not a project that has none.
     *
     * The first value ever set in a new `.env.production` finds no declaration
     * in the file, because there is no file yet. The project can still hold
     * that environment's keypair already: in `.env.keys`, with its private
     * half saved as the deploy secret. Generating another appended a second
     * pair to `.env.keys` under the same two names and encrypted the file with
     * it, so the secret the deploy already had could not decrypt the file that
     * was just created for it.
     *
     * A pair is only taken over when its halves are proven to belong together.
     */
    if (!skipEncryption && !publicKey) {
      const existing = existingEnvKeypair(keysPath, options.file)

      if (existing) {
        publicKey = existing.publicKey
        // Under the name the pair is kept by, so the private half is looked
        // for under the matching name.
        declarePublicKey(declared?.name ?? existing.name, existing.publicKey)
      }
    }

    // If no usable keypair and encryption requested, generate one
    if (!skipEncryption && !publicKey) {
      const keypair = generateKeypair()
      publicKey = keypair.publicKey

      // Save keys
      let keysContent = ''

      if (existsSync(keysPath)) {
        keysContent = readFileSync(keysPath, 'utf-8')
      }

      keysContent += `\n${publicKeyName}="${keypair.publicKey}"\n${privateKeyName}="${keypair.privateKey}"\n`
      writePrivateKeys(keysPath, keysContent)

      // Under the name the file already used, so a project that deliberately
      // writes the plain `DOTENV_PUBLIC_KEY` keeps it and dotenvx keeps
      // looking for the private half under the matching plain name.
      declarePublicKey(declaredName, publicKey)
    }

    // Encrypt value if needed
    let finalValue = value
    let notice: string | undefined

    if (!skipEncryption && publicKey) {
      assertMatchingPrivateKey(publicKey, keysPath, options.file)
      finalValue = encryptValue(value, publicKey)
      if (containsVariableReference(value))
        notice = unexpandedReferenceNotice([key], true)
    }

    // Second pass: update or add key
    const serializedValue = `${key}="${escapeEnvDoubleQuoted(finalValue)}"`

    for (let i = 0; i < lines.length; i++) {
      const lineEntry = lines[i]
      if (lineEntry === undefined) continue

      const line = lineEntry.trim()

      if (line.startsWith(`${key}=`)) {
        lines[i] = serializedValue
        found = true
        break
      }
    }

    if (!found) {
      lines.push(serializedValue)
    }

    const output = lines.join('\n')
    writeFileSync(envPath, output, 'utf-8')

    const modeLabel = options.plain
      ? ''
      : isPureReference
        ? ' (kept unencrypted as variable reference)'
        : ' with encryption'

    return {
      success: true,
      output: `set ${key}${modeLabel} (${options.file || '.env'})`,
      ...(notice ? { notice } : {}),
    }
  }
  catch (error) {
    return {
      success: false,
      error: `Failed to set: ${error instanceof Error ? error.message : 'Unknown error'}`,
    }
  }
}

/** Replace an app key and its keyring in the same file write, without changing the env keypair. */
export function rotateAppKeyFile(newKey: string, options: Pick<SetOptions, 'file' | 'cwd'> = {}, configuredPrevious: readonly string[] = []): number {
  const envPath = realpathSync(resolve(options.cwd ?? process.cwd(), options.file || '.env'))
  const content = readFileSync(envPath, 'utf8')
  const lines = splitEnvLines(content.replace(/\r\n/g, '\n'))
  const assignment = /^\s*(?:export\s+)?(APP_KEY|APP_PREVIOUS_KEYS)\s*=/
  const privateKey = resolveEnvPrivateKey({ cwd: dirname(envPath), file: options.file })
  const { parsed, skippedEncrypted } = parse(content, { privateKey })
  if (skippedEncrypted.some(name => name === 'APP_KEY' || name === 'APP_PREVIOUS_KEYS'))
    throw new Error('The selected env file contains an unreadable app key or keyring. Supply its dotenv private key.')

  const oldKey = parsed.APP_KEY
  if (!oldKey)
    throw new Error('The selected env file does not define APP_KEY. Set the current key in that file before rotating it.')
  if (oldKey.includes(',') || oldKey.trim() !== oldKey)
    throw new Error('The current APP_KEY cannot be represented in a comma-separated keyring.')

  const previous = parsed.APP_PREVIOUS_KEYS?.split(',') ?? configuredPrevious
  const ring = [...new Set([oldKey, ...previous.map(key => key.trim())].filter(key => key && key !== newKey))]
  const declared = declaredEnvPublicKey(content, options.file)
  if (declared && (!privateKey || !publicKeyMatchesPrivateKey(declared.key, privateKey)))
    throw new Error('The selected env file requires its matching dotenv private key before rotating the app key.')

  const encoded = (value: string): string => {
    const stored = declared ? encryptValue(value, declared.key) : value
    return `"${escapeEnvDoubleQuoted(stored).replace(/\$/g, '\\$')}"`
  }

  const replacement = new Map([
    ['APP_KEY', encoded(newKey)],
    ['APP_PREVIOUS_KEYS', encoded(ring.join(','))],
  ])
  const output: string[] = []

  for (const line of lines) {
    const name = line.match(assignment)?.[1]

    if (!name) {
      output.push(line)
      continue
    }

    const value = replacement.get(name)

    if (value !== undefined) {
      output.push(`${name}=${value}`)
      replacement.delete(name)
    }
  }

  while (output.at(-1) === '') output.pop()
  for (const [name, value] of replacement) output.push(`${name}=${value}`)
  output.push('')
  const text = output.join('\n')
  writePrivateKeys(envPath, content.includes('\r\n') ? text.replace(/\n/g, '\r\n') : text)
  return ring.length
}

/**
 * Why a file's encrypted values could not be read, naming the key material
 * rather than the variable. "Key not found: DB_CONNECTION" sent people to a
 * file where the variable plainly was, while the actual problem was a missing
 * or mismatched private key (stacksjs/stacks#2956).
 */
function undecryptableMessage(
  unreadable: string[],
  parsed: Record<string, string>,
  privateKey: string | undefined,
  options: GetOptions,
): string {
  const file = options.file || '.env'
  const keysFile = options.keysFile || '.env.keys'
  const [privateKeyName] = envPrivateKeyNames(options.file)
  const values = `${unreadable.length === 1 ? 'Value' : 'Values'} that cannot be decrypted: ${unreadable.join(', ')}.`

  if (!privateKey) {
    return [
      `Cannot read ${file}: no private key for it.`,
      `  Expected ${privateKeyName} in ${keysFile} or the environment, and found neither.`,
      `  ${values}`,
    ].join('\n')
  }

  const publicKeyName = envPublicKeyNames(options.file).find(name => parsed[name])
  const declared = publicKeyName ? parsed[publicKeyName] : undefined
  const reason = declared && !publicKeyMatchesPrivateKey(declared, privateKey)
    ? `  The private key found for it does not match ${publicKeyName} in the file, so it belongs to a different key pair.`
    : `  The private key found for it did not decrypt them. It may belong to a different key pair, or the values may be damaged.`

  return [`Cannot read ${file}: its private key does not decrypt it.`, reason, `  ${values}`].join('\n')
}

/**
 * Get environment variable(s)
 */
export function getEnv(
  key?: string,
  options: GetOptions = {},
): { success: boolean, output?: string, error?: string } {
  const cwd = options.cwd || process.cwd()
  const envPath = resolve(cwd, options.file || '.env')

  if (!existsSync(envPath)) {
    return { success: false, error: `File not found: ${envPath}` }
  }

  try {
    const privateKey = resolveEnvPrivateKey(options)

    // Load and parse .env file
    const envContent = readFileSync(envPath, 'utf-8')
    const { parsed, skippedEncrypted } = parse(envContent, { privateKey })
    const unreadable = key && !options.all ? skippedEncrypted.filter(name => name === key) : skippedEncrypted
    if (unreadable.length > 0)
      return { success: false, error: undecryptableMessage(unreadable, parsed, privateKey, options) }

    // Get specific key
    if (key && !options.all) {
      const value = parsed[key]
      if (value === undefined) {
        return { success: false, error: `Key not found: ${key}` }
      }

      return { success: true, output: value }
    }

    // The file, and only the file. Merging the process environment in answered
    // a question about one file with every variable the caller had exported,
    // which in CI wrote the runner's environment to the log (stacksjs/stacks#2956).
    const result = parsed

    // Format output
    let output: string

    const shellQuote = (value: string): string =>
      /^[A-Za-z0-9_./:@+-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`
    const assertSafeEnvKey = (key: string): string => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
        throw new Error(`Invalid environment variable identifier: ${JSON.stringify(key)}`)

      return key
    }

    switch (options.format) {
      case 'shell':
        output = Object.entries(result)
          .map(([k, v]) => `${assertSafeEnvKey(k)}=${shellQuote(String(v))}`)
          .join(' ')
        break

      case 'eval':
        output = Object.entries(result)
          .map(([k, v]) => `${assertSafeEnvKey(k)}=${shellQuote(String(v))}`)
          .join('\n')
        break

      case 'json':
      default:
        output = options.prettyPrint
          ? JSON.stringify(result, null, 2)
          : JSON.stringify(result)
        break
    }

    return { success: true, output }
  }
  catch (error) {
    return {
      success: false,
      error: `Failed to get: ${error instanceof Error ? error.message : 'Unknown error'}`,
    }
  }
}

/**
 * Get keypair for .env file
 */
export function getKeypair(
  keyName?: string,
  options: { file?: string, keysFile?: string, format?: 'json' | 'shell', cwd?: string } = {},
): { success: boolean, output?: string, error?: string } {
  const cwd = options.cwd || process.cwd()
  const keysPath = resolve(cwd, options.keysFile || '.env.keys')

  if (!existsSync(keysPath)) {
    return { success: false, error: `Keys file not found: ${keysPath}` }
  }

  try {
    const keysContent = readFileSync(keysPath, 'utf-8')
    const { parsed } = parse(keysContent)

    const envFileName = options.file || '.env'
    const baseName = envFileName.split('/').pop() || ''
    const env = baseName.replace(/^\.env\./, '').replace(/^\.env$/, '').toUpperCase()
    const publicKeyName = env ? `DOTENV_PUBLIC_KEY_${env}` : 'DOTENV_PUBLIC_KEY'
    const privateKeyName = env ? `DOTENV_PRIVATE_KEY_${env}` : 'DOTENV_PRIVATE_KEY'

    // Get specific key
    if (keyName) {
      const value = parsed[keyName]
      if (!value) {
        return { success: false, error: `Key not found: ${keyName}` }
      }

      return { success: true, output: value }
    }

    // Get keypair
    const keypair = {
      [publicKeyName]: parsed[publicKeyName],
      [privateKeyName]: parsed[privateKeyName],
    }

    const output = options.format === 'shell'
      ? `${publicKeyName}=${keypair[publicKeyName]} ${privateKeyName}=${keypair[privateKeyName]}`
      : JSON.stringify(keypair)

    return { success: true, output }
  }
  catch (error) {
    return {
      success: false,
      error: `Failed to get keypair: ${error instanceof Error ? error.message : 'Unknown error'}`,
    }
  }
}

export interface RotateOptions {
  file?: string
  keysFile?: string
  key?: string // Specific key to re-encrypt
  excludeKey?: string // Key pattern to exclude
  /**
   * Print the rotation instead of applying it. Writes nothing at all: the new
   * env content comes back as `output`, the new keypair as `notice`.
   */
  stdout?: boolean
  /** Report what would change. Writes nothing and generates no key material. */
  dryRun?: boolean
  cwd?: string
}

export interface RotateResult {
  success: boolean
  output?: string
  error?: string
  /**
   * Text for stderr rather than stdout, so a caller redirecting `--stdout`
   * captures only the env file while the keypair still reaches the operator.
   */
  notice?: string
}

/** Replace (or add) this file's keypair in a `.env.keys` body. */
function rotatedKeysContent(
  keysContent: string,
  keypair: { publicKey: string, privateKey: string },
  publicKeyName: string,
  privateKeyName: string,
): string {
  const lines = keysContent.split('\n')
  let replacedPublic = false
  let replacedPrivate = false

  for (let i = 0; i < lines.length; i++) {
    const entry = lines[i]
    if (entry === undefined) continue

    if (entry.startsWith(`${publicKeyName}=`)) {
      lines[i] = `${publicKeyName}="${keypair.publicKey}"`
      replacedPublic = true
    }
    else if (entry.startsWith(`${privateKeyName}=`)) {
      lines[i] = `${privateKeyName}="${keypair.privateKey}"`
      replacedPrivate = true
    }
  }

  if (!replacedPublic) lines.push(`${publicKeyName}="${keypair.publicKey}"`)
  if (!replacedPrivate) lines.push(`${privateKeyName}="${keypair.privateKey}"`)
  return `${lines.join('\n').replace(/\n+$/, '')}\n`
}

/**
 * Rotate an env file's keypair and re-encrypt every value under the new one.
 *
 * A rotation is only meaningful as a PAIR: the re-encrypted file and the
 * keypair that opens it have to land together, or one of them is useless.
 * `--stdout` used to break that pair - it replaced the keypair in `.env.keys`
 * and printed the new env content instead of writing it, so the file left on
 * disk was still encrypted under a private key that had just been overwritten,
 * and every value in it was unrecoverable (stacksjs/stacks#2398). It now writes
 * nothing and hands back both halves. `--dry-run` writes nothing either, and
 * does not even generate a keypair: a preview that produced real key material
 * and threw it away would be a rotation, not a preview.
 */
export function rotateKeypair(options: RotateOptions = {}): RotateResult {
  // Decrypt into memory. The `stdout: true` here is what keeps the plaintext
  // off disk, and is unrelated to this function's own `stdout` option.
  const decryptResult = decryptEnv({
    file: options.file,
    keysFile: options.keysFile,
    stdout: true,
    cwd: options.cwd,
  })

  if (!decryptResult.success) {
    return decryptResult
  }

  if (decryptResult.output === undefined) return { success: false, error: 'Rotation produced no decrypted content' }

  const cwd = options.cwd || process.cwd()
  const envFileName = options.file || '.env'
  const keysFileName = options.keysFile || '.env.keys'
  const envPath = resolve(cwd, envFileName)
  const keysPath = resolve(cwd, keysFileName)
  const { publicKeyName, privateKeyName } = envKeyNames(options.file)

  // Checked before `--stdout`, so asking for both gets the safer one.
  if (options.dryRun) {
    const values = encryptableKeys(decryptResult.output, options)
    return {
      success: true,
      output: [
        'Dry run: nothing was written.',
        `${envFileName}: ${values.length} value${values.length === 1 ? '' : 's'} would be re-encrypted under a new ${publicKeyName}.`,
        `${keysFileName}: ${publicKeyName} and ${privateKeyName} would be replaced.`,
        `The current ${privateKeyName} decrypts nothing once that happens, so keep a copy until the rotation is verified.`,
      ].join('\n'),
    }
  }

  const keypair = generateKeypair()
  const { content: nextEnv, unexpandedReferenceKeys } = encryptedEnvContent(decryptResult.output, keypair.publicKey, publicKeyName, options)
  const referenceNotice = unexpandedReferenceNotice(unexpandedReferenceKeys)

  if (options.stdout) {
    const keypairNotice = [
      `Nothing was written. To adopt the output above, put this keypair in ${keysFileName}:`,
      '',
      `${publicKeyName}="${keypair.publicKey}"`,
      `${privateKeyName}="${keypair.privateKey}"`,
      '',
      `Without it that output cannot be decrypted. Run without --stdout to have both applied together.`,
    ].join('\n')

    return {
      success: true,
      output: nextEnv,
      notice: referenceNotice ? `${keypairNotice}\n\n${referenceNotice}` : keypairNotice,
    }
  }

  const originalEnv = readFileSync(envPath)
  const originalKeys = readFileSync(keysPath)
  const nextKeys = rotatedKeysContent(originalKeys.toString('utf8'), keypair, publicKeyName, privateKeyName)

  const token = `${process.pid}-${Date.now()}`
  const envTemp = resolve(dirname(envPath), `.${basename(envPath)}.${token}.rotate`)
  const keysTemp = resolve(dirname(keysPath), `.${basename(keysPath)}.${token}.rotate`)

  try {
    writeFileSync(envTemp, nextEnv, { encoding: 'utf8', mode: 0o600 })
    writeFileSync(keysTemp, nextKeys, { encoding: 'utf8', mode: 0o600 })
    renameSync(envTemp, envPath)

    try {
      renameSync(keysTemp, keysPath)
    }
    catch (error) {
      writeFileSync(envPath, originalEnv)
      throw error
    }

    return {
      success: true,
      output: `✔ rotated (${envFileName}) to encrypted:v2`,
      ...(referenceNotice ? { notice: referenceNotice } : {}),
    }
  }
  catch (error) {
    if (!existsSync(keysPath)) writePrivateKeys(keysPath, originalKeys)
    return { success: false, error: `Failed to rotate without exposing plaintext: ${error instanceof Error ? error.message : 'Unknown error'}` }
  }
  finally {
    rmSync(envTemp, { force: true })
    rmSync(keysTemp, { force: true })
  }
}

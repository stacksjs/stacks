import { chmodSync, copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { generateKeypair } from '@stacksjs/env'
import { projectPath } from '@stacksjs/path'
import { generateAppKey } from '@stacksjs/security'

function upsertEnvLine(content: string, key: string, value: string): string {
  if (!key || /[\r\n\0=]/.test(key))
    throw new Error(`Invalid environment variable key: ${key}`)
  if (/[\r\n\0]/.test(value))
    throw new Error(`Environment variable value for ${key} must not contain newlines or null bytes`)

  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const keyPattern = new RegExp(`^${escapedKey}=.*$`, 'm')
  const nextLine = `${key}=${value}`

  if (keyPattern.test(content))
    return content.replace(keyPattern, () => nextLine)

  if (!content)
    return `${nextLine}\n`

  return `${content}${content.endsWith('\n') ? '' : '\n'}${nextLine}\n`
}

export interface GenerateProjectKeysOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
}

export interface GenerateProjectKeysResult {
  appKey: string
  generatedKeypair: boolean
  publicKey?: string
}

/**
 * Generate `APP_KEY` in `.env` and — idempotently — a dotenvx-style keypair
 * with `DOTENV_PUBLIC_KEY` in `.env` and `DOTENV_PRIVATE_KEY` ONLY in
 * `.env.keys` (mode `0o600`).
 */
export async function generateProjectKeys(
  options: GenerateProjectKeysOptions = {},
): Promise<GenerateProjectKeysResult> {
  const root = options.cwd ?? projectPath()
  const env = options.env ?? process.env
  const envPath = join(root, '.env')
  const envExamplePath = join(root, '.env.example')
  const envKeysPath = join(root, '.env.keys')

  // Bootstrap a `.env` from `.env.example` if the user hasn't created one yet —
  // the rest of the action writes the freshly-generated keys into that file.
  if (!existsSync(envPath)) {
    if (existsSync(envExamplePath))
      copyFileSync(envExamplePath, envPath)
    else
      writeFileSync(envPath, '', 'utf-8')
  }

  // `APP_KEY` is the framework-wide symmetric secret (sessions, signed URLs,
  // encrypted cookie payloads). Always regenerate when this action runs —
  // callers invoke it explicitly via `buddy key:generate`.
  const appKey = generateAppKey()
  let envText = (() => {
    try { return readFileSync(envPath, 'utf-8') }
    catch { return '' }
  })()

  envText = upsertEnvLine(envText, 'APP_KEY', appKey)
  writeFileSync(envPath, envText, 'utf-8')

  // `.env` encryption keypair (stacksjs/stacks#1053). dotenvx-style:
  //   - DOTENV_PUBLIC_KEY  → embedded in .env, used by `env:set` / `env:encrypt`
  //     to encrypt new values
  //   - DOTENV_PRIVATE_KEY → kept ONLY in .env.keys (mode 0o600, or platform
  //     secret manager in serverless) and used by the runtime parser to decrypt
  //     at boot. NEVER written to `.env`.
  //
  // Idempotent — skip regeneration when both keys already exist so callers can
  // run `key:generate` to refresh APP_KEY without invalidating their encrypted
  // .env values (which would lose every secret on the file).
  const envKeysText = (() => {
    try { return readFileSync(envKeysPath, 'utf-8') }
    catch { return '' }
  })()

  const hasPublic = /^DOTENV_PUBLIC_KEY=.+$/m.test(envText)
  const hasPrivate = /^DOTENV_PRIVATE_KEY=.+$/m.test(envText)
    || /^DOTENV_PRIVATE_KEY(?:_[A-Z0-9_]+)?=.+$/m.test(envKeysText)
    || Boolean(env.DOTENV_PRIVATE_KEY)

  if (!hasPublic && !hasPrivate) {
    const { publicKey, privateKey } = generateKeypair()
    const updatedEnv = upsertEnvLine(envText, 'DOTENV_PUBLIC_KEY', publicKey)
    writeFileSync(envPath, updatedEnv, 'utf-8')

    const header = envKeysText
      ? envKeysText
      : '# Private decryption keys — DO NOT COMMIT THIS FILE\n'
    const updatedKeys = upsertEnvLine(header, 'DOTENV_PRIVATE_KEY', privateKey)
    writeFileSync(envKeysPath, updatedKeys, { encoding: 'utf-8', mode: 0o600 })
    chmodSync(envKeysPath, 0o600)

    return { appKey, generatedKeypair: true, publicKey }
  }

  return { appKey, generatedKeypair: false }
}

if (import.meta.main) {
  await generateProjectKeys()
}

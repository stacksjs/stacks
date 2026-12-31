import { randomInt } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getEnv } from '@stacksjs/env/cli'
import { declaredEnvironmentName } from '@stacksjs/env/environment-names'
import { normalizeEnvironmentName } from '@stacksjs/env/integrations'
import { ACCESS_QUERY, createAccessToken } from '@stacksjs/router/password-protection'
import { protectionRequired } from './deploy-protection'
import { envFileForEnvironment, envFileKeys } from './dns-credentials'

const PASSWORD_KEY = 'APP_ACCESS_PASSWORD'
const MIN_PASSWORD_LENGTH = 8
const MAX_LINK_SECONDS = 365 * 24 * 60 * 60

/** The environment a command was given, by the name it is deployed under. */
export function protectedEnvironmentName(value: unknown, declared: readonly string[] = []): string | undefined {
  return typeof value === 'string' && normalizeEnvironmentName(value) ? declaredEnvironmentName(value, declared) : undefined
}

/** The env file that environment's servers read their settings from. */
export function protectionEnvFile(environment: string, directory: string): string {
  const file = envFileForEnvironment(environment, directory)
  return environment === 'local' || (environment === 'development' && !existsSync(join(directory, file))) ? '.env' : file
}

/**
 * A password to read out loud or paste: four groups of five from an alphabet
 * with no look-alikes, which is about 99 bits.
 */
export function generateAccessPassword(): string {
  const alphabet = '23456789abcdefghjkmnpqrstuvwxyz'
  return Array.from({ length: 4 }, () => Array.from({ length: 5 }, () => alphabet[randomInt(alphabet.length)]).join('')).join('-')
}

/** Why a password cannot be used, or undefined when it can. */
export function accessPasswordProblem(password: string): string | undefined {
  if (password.trim().length < MIN_PASSWORD_LENGTH)
    return `Use at least ${MIN_PASSWORD_LENGTH} characters.`
  // An env file holds one line per value, and HTTP Basic cannot carry a
  // control character either.
  if (/[\0-\x1F\x7F]/.test(password.trim()))
    return 'Use one line of text.'
  if (/^(?:encrypted|enc):/.test(password.trim()))
    return 'That is an encrypted value, not the password it holds.'

  return undefined
}

/** `90m`, `12h`, `7d` or `2w` in seconds. */
export function linkLifetime(value: string): number {
  const match = /^(\d{1,4})\s*([mhdw])$/.exec(value.trim().toLowerCase())
  const unit = { m: 60, h: 3600, d: 86_400, w: 604_800 }[match?.[2] ?? '']
  const seconds = match && unit ? Number(match[1]) * unit : 0
  if (seconds <= 0 || seconds > MAX_LINK_SECONDS)
    throw new Error(`'${value}' is not a time a link can last. Use for example 90m, 12h, 7d or 2w, up to a year.`)

  return seconds
}

export interface EnvironmentProtection {
  environment: string
  file: string
  /** A password is set. Its value is never read here. */
  hasPassword: boolean
  /** config/security.ts refuses to run this environment without one. */
  required: boolean
}

/** Every environment this project has a file for, and whether it asks for a password. */
export function listEnvironmentProtection(directory: string, required?: Parameters<typeof protectionRequired>[0]): EnvironmentProtection[] {
  const names = readdirSync(directory)
    .map(name => /^\.env\.([\w-]+)$/.exec(name)?.[1])
    .filter((name): name is string => name !== undefined && !['example', 'keys', 'local', 'vault'].includes(name))
  const order = ['production', 'prod', 'staging', 'stage', 'preview', 'development', 'dev']
  const rank = (name: string): number => order.includes(name) ? order.indexOf(name) : order.length
  if (!names.includes('development') && !names.includes('dev') && existsSync(join(directory, '.env')))
    names.push('development')

  return names
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
    .map((environment) => {
      const file = protectionEnvFile(environment, directory)
      return {
        environment,
        file,
        hasPassword: envFileKeys(readFileSync(join(directory, file), 'utf8')).has(PASSWORD_KEY) && !isReadableAndEmpty(file, directory),
        required: protectionRequired(required, environment),
      }
    })
}

/** `--off` on an encrypted file leaves an encrypted empty value, which looks set until it is opened. */
function isReadableAndEmpty(file: string, directory: string): boolean {
  const result = getEnv(PASSWORD_KEY, { file, cwd: directory })
  return result.success && !result.output?.trim()
}

/** One value of an environment's file, decrypted, or undefined when it is not set. */
function readValue(key: string, file: string, directory: string): string | undefined {
  if (!existsSync(join(directory, file)) || !envFileKeys(readFileSync(join(directory, file), 'utf8')).has(key))
    return undefined

  const result = getEnv(key, { file, cwd: directory })
  if (!result.success)
    throw new Error(result.error ?? `Could not read ${key} from ${file}.`)

  return result.output?.trim() || undefined
}

/**
 * An address that opens a protected environment without its password, until
 * it expires. Signed with that environment's own password and APP_KEY, which
 * its env file holds, so nothing is stored and no server is asked.
 */
export function createAccessLink(options: { environment: string, directory: string, expiresIn: number, path?: string, url?: string }): string {
  const file = protectionEnvFile(options.environment, options.directory)
  const password = readValue(PASSWORD_KEY, file, options.directory)
  if (!password)
    throw new Error(`${options.environment} has no password, so there is nothing to share a way past. Set one with: buddy protect ${options.environment}`)

  const configured = options.url?.trim() || readValue('APP_URL', file, options.directory)
  if (!configured)
    throw new Error(`${file} has no APP_URL. Name the address with --url.`)

  const url = new URL(options.path || '/', /^https?:\/\//.test(configured) ? configured : `https://${configured}`)
  url.searchParams.set(ACCESS_QUERY, createAccessToken({
    expiresIn: options.expiresIn,
    password,
    appKey: readValue('APP_KEY', file, options.directory) ?? '',
  }))
  return url.toString()
}

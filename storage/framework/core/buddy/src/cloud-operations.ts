import type { CdnPurgeRequest } from '@stacksjs/cloud'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import { resultFailed } from './result'

/**
 * The parts of the destructive `buddy cloud:*` commands that decide something:
 * whether to go ahead, with whose credentials, and whether it worked. Kept
 * apart from the commands so each can be tested without a cloud to destroy.
 */

export interface DeletionGuard {
  /** The command as typed, e.g. `cloud:cleanup`. */
  command: string
  environment: string
  /** What goes, for the warning: `the "production" cloud infrastructure (...)`. */
  what: string
  /** `--yes` was given. */
  yes?: boolean
  /** Someone is there to answer. */
  interactive: boolean
  ask: (question: string) => Promise<string>
  warn: (message: string) => void
}

/** `'refused'` is a failure (nobody could answer); `'declined'` is an answer. */
export async function confirmDeletion(guard: DeletionGuard): Promise<'confirmed' | 'refused' | 'declined'> {
  if (guard.yes)
    return 'confirmed'

  if (!guard.interactive) {
    guard.warn(`Refusing to delete ${guard.what} from a non-interactive shell without confirmation.`)
    guard.warn(`Re-run with \`--yes\` to confirm (e.g. in CI): \`buddy ${guard.command} --yes\``)
    return 'refused'
  }

  guard.warn(`This will permanently delete ${guard.what}. This cannot be undone.`)
  const typed = await guard.ask(`Type the environment name "${guard.environment}" to confirm (blank to cancel):`)
  return typed.trim() === guard.environment ? 'confirmed' : 'declined'
}

export interface CleanupStep {
  label: string
  fn: () => Promise<unknown>
  /** Failures that only mean there was nothing to remove. */
  ignoreErrors?: string[]
}

export interface CleanupLog {
  info: (message: string) => unknown
  warn: (message: string) => unknown
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Run every step, whatever became of the ones before it, and return what
 * failed. An empty list is the only answer that means it all went.
 */
export async function runCleanupSteps(steps: CleanupStep[], log: CleanupLog): Promise<Array<{ label: string, error: string }>> {
  const failures: Array<{ label: string, error: string }> = []

  for (const step of steps) {
    log.info(`Removing any ${step.label}...`)
    let failure: string | undefined

    try {
      const result = await step.fn() as { error?: unknown, value?: unknown } | undefined
      const failed: boolean = resultFailed(result)
      if (failed)
        failure = errorText(result?.error)
      else if (result?.value)
        log.info(String(result.value))
    }
    catch (error) {
      failure = errorText(error) || 'AWS SDK error'
    }

    if (failure !== undefined && !step.ignoreErrors?.includes(failure)) {
      log.warn(`${step.label} cleanup issue: ${failure}`)
      failures.push({ label: step.label, error: failure })
    }
  }

  return failures
}

const AWS_KEYS = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_REGION', 'AWS_ACCOUNT_ID'] as const

function usable(value: string | undefined): value is string {
  return Boolean(value) && !value!.startsWith('encrypted:')
}

/**
 * Put the environment's own AWS credentials in `env`, read the way the app
 * reads them: decrypted, and from every file that applies. Credentials already
 * exported win. Only a complete pair replaces `AWS_PROFILE`; without one the
 * profile is the credential, and stays.
 *
 * Throws when the files hold credentials this machine cannot decrypt, instead
 * of signing requests with ciphertext.
 */
export async function useAwsCredentials(environment: string, options: { cwd: string, env?: Record<string, string | undefined> }): Promise<'environment' | 'files' | 'profile' | 'none'> {
  const env = options.env ?? process.env
  const exported = usable(env.AWS_ACCESS_KEY_ID) && usable(env.AWS_SECRET_ACCESS_KEY)

  if (!exported) {
    const { environmentFiles, parse, resolvePrivateKey } = await import('@stacksjs/env')
    const privateKey = resolvePrivateKey({ env: environment, cwd: options.cwd })
    const found: Record<string, string> = {}
    const locked = new Map<string, string>()

    for (const file of environmentFiles(environment, options.cwd)) {
      const path = resolve(options.cwd, file)
      if (!existsSync(path))
        continue

      const { parsed, skippedEncrypted } = parse(readFileSync(path, 'utf-8'), { privateKey, processEnv: {} })

      for (const key of AWS_KEYS) {
        if (usable(parsed[key])) {
          found[key] = parsed[key]
          locked.delete(key)
        }
        else if (skippedEncrypted?.includes(key)) {
          delete found[key]
          locked.set(key, file)
        }
      }
    }

    if (found.AWS_ACCESS_KEY_ID && found.AWS_SECRET_ACCESS_KEY) {
      // The pair and its token belong together; a token left over from
      // somewhere else would invalidate both.
      delete env.AWS_SESSION_TOKEN

      for (const key of AWS_KEYS) {
        if (found[key] && (key.includes('KEY') || key === 'AWS_SESSION_TOKEN' || !usable(env[key])))
          env[key] = found[key]
      }

      delete env.AWS_PROFILE
      return 'files'
    }

    const lockedFile = locked.get('AWS_ACCESS_KEY_ID') ?? locked.get('AWS_SECRET_ACCESS_KEY')
    if (lockedFile && !env.AWS_PROFILE)
      throw new Error(`The AWS credentials in ${lockedFile} are encrypted and cannot be read here. Set DOTENV_PRIVATE_KEY_${environment.toUpperCase()}, or export AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.`)
    // Bun preloads env files without decrypting them.
    for (const key of AWS_KEYS) {
      if (env[key] && !usable(env[key]))
        delete env[key]
    }

    return env.AWS_PROFILE ? 'profile' : 'none'
  }

  delete env.AWS_PROFILE
  return 'environment'
}

/**
 * What `--paths` asks the CDN to drop. Comma or space separated, as full URLs
 * or paths. Cloudflare only purges exact URLs, so a path needs the site's
 * address, and a wildcard is refused: purging everything instead would be more
 * than was asked for, and purging nothing would look like it worked.
 */
export function cdnPurgeRequest(paths: unknown, provider: string, siteUrl?: string): CdnPurgeRequest {
  if (paths === undefined || paths === null || paths === false)
    return { everything: true }

  const entries = typeof paths === 'string' ? paths.split(/[\s,]+/).filter(Boolean) : []
  if (entries.length === 0)
    throw new Error('--paths needs at least one path, e.g. --paths /blog,/pricing. Leave it out to invalidate everything.')
  if (entries.some(entry => entry === '/*' || entry === '*'))
    return { everything: true }

  const wildcards = entries.filter(entry => entry.includes('*'))

  if (provider !== 'cloudflare') {
    const misplaced = wildcards.find(entry => entry.indexOf('*') !== entry.length - 1)
    if (misplaced)
      throw new Error(`"${misplaced}" cannot be invalidated: a * is only allowed at the end of a path.`)

    const exact = entries.filter(entry => !entry.includes('*'))
    return {
      ...(exact.length > 0 ? { urls: exact } : {}),
      ...(wildcards.length > 0 ? { prefixes: wildcards } : {}),
    }
  }

  if (wildcards.length > 0)
    throw new Error(`Cloudflare cannot invalidate "${wildcards[0]}": it takes exact paths only. Name each path, or leave out --paths to invalidate everything.`)

  return {
    urls: entries.map((entry) => {
      if (/^https?:\/\//i.test(entry))
        return entry
      if (!siteUrl)
        throw new Error(`"${entry}" needs the site's address. Set APP_URL, or pass the full URL.`)

      const base = /^https?:\/\//i.test(siteUrl) ? siteUrl : `https://${siteUrl}`
      return new URL(entry.startsWith('/') ? entry : `/${entry}`, base).href
    }),
  }
}

import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { bold, cyan, dim, formatTable, green, intro, log, outro } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'

const REDACTED = '[REDACTED]'

const SAFE_KEY_NAMES = new Set([
  'primarykey',
  'foreignkey',
  'localkey',
  'ownerkey',
  'morphkey',
  'routekey',
  'keyby',
  'maxkeys',
  'hotkey',
  'hotkeys',
  'keyprefix',
  'cachekey',
  'sortkey',
  'partitionkey',
  'publickey',
  'public_key',
  'keyid',
  'key_id',
])

const SECRET_KEY_PATTERN = /(?:^|[_-])(secret|password|passwd|pwd|passphrase|token|apikey|api_key|privatekey|private_key|accesskey|access_key|secretkey|secret_key|signingkey|signing_key|encryptionkey|encryption_key|clientsecret|client_secret|webhooksecret|webhook_secret|authkey|auth_key|credential|credentials|dsn|bearer|authorization|app_key)(?:$|[_-])|secret$|password$|passwd$|token$|privateKey$|apiKey$|accessKey$|secretKey$|signingKey$|encryptionKey$|clientSecret$|webhookSecret$|passphrase$|connectionString$/i

function isSecretKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9_]/g, '')
  if (SAFE_KEY_NAMES.has(normalized))
    return false
  if (key.toLowerCase() === 'key')
    return true
  return SECRET_KEY_PATTERN.test(key)
}

/**
 * Recursively clone a configuration value, replacing sensitive secret values
 * (passwords, tokens, API keys, app keys, private keys, DSNs, etc.) with
 * `"[REDACTED]"`.
 */
export function redactConfigSecrets(value: unknown, parentKey?: string): unknown {
  if (parentKey && isSecretKey(parentKey)) {
    if (typeof value === 'string')
      return value.length > 0 ? REDACTED : ''
    if (typeof value === 'number')
      return REDACTED
  }

  if (value === null || value === undefined || typeof value !== 'object')
    return value

  if (Array.isArray(value))
    return value.map(item => redactConfigSecrets(item))

  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isSecretKey(key) && (typeof entry === 'string' || typeof entry === 'number')) {
      out[key] = typeof entry === 'string' && entry.length === 0 ? '' : REDACTED
    }
    else {
      out[key] = redactConfigSecrets(entry, key)
    }
  }
  return out
}

function lookupDotPath(root: Record<string, unknown>, dotPath: string): { found: boolean, value: unknown } {
  const segments = dotPath.split('.').filter(Boolean)
  if (segments.length === 0)
    return { found: false, value: undefined }

  let current: unknown = root
  for (const segment of segments) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, segment))
      return { found: false, value: undefined }
    current = (current as Record<string, unknown>)[segment]
  }
  return { found: current !== undefined, value: current }
}

export interface ConfigShowResult {
  source: 'cache' | 'live'
  section: string | null
  found: boolean
  value: unknown
}

/**
 * Load either the cached configuration snapshot (when present) or the live
 * merged configuration, optionally scoped to a dot-path section, with all
 * secret keys redacted.
 */
export async function resolveConfigForShow(
  section?: string,
  options: { cachePath?: string } = {},
): Promise<ConfigShowResult> {
  const {
    awaitConfig,
    configGet,
    configHas,
    hasConfigCache,
    readConfigCache,
    serializeConfigSnapshot,
  } = await import('@stacksjs/config')

  const trimmedSection = section?.trim() || null
  const useCache = hasConfigCache(options.cachePath)

  if (useCache) {
    const cached = readConfigCache(options.cachePath)
    if (cached) {
      if (!trimmedSection) {
        return {
          source: 'cache',
          section: null,
          found: true,
          value: redactConfigSecrets(cached),
        }
      }

      const lookedUp = lookupDotPath(cached, trimmedSection)
      const leafKey = trimmedSection.split('.').pop()
      return {
        source: 'cache',
        section: trimmedSection,
        found: lookedUp.found,
        value: lookedUp.found ? redactConfigSecrets(lookedUp.value, leafKey) : undefined,
      }
    }
  }

  await awaitConfig().catch(() => {})

  if (!trimmedSection) {
    const snapshot = serializeConfigSnapshot()
    return {
      source: 'live',
      section: null,
      found: true,
      value: redactConfigSecrets(snapshot),
    }
  }

  if (!configHas(trimmedSection)) {
    return {
      source: 'live',
      section: trimmedSection,
      found: false,
      value: undefined,
    }
  }

  const rawValue = configGet(trimmedSection)
  const serialized = typeof rawValue === 'object' && rawValue !== null && !Array.isArray(rawValue)
    ? serializeConfigSnapshot(rawValue as Record<string, unknown>)
    : rawValue
  const leafKey = trimmedSection.split('.').pop()

  return {
    source: 'live',
    section: trimmedSection,
    found: true,
    value: redactConfigSecrets(serialized, leafKey),
  }
}

function flattenEntries(value: unknown, prefix = ''): Array<[string, string]> {
  if (value === null || value === undefined || typeof value !== 'object') {
    return [[prefix || 'value', typeof value === 'string' ? value : JSON.stringify(value)]]
  }

  if (Array.isArray(value)) {
    return [[prefix || 'value', JSON.stringify(value)]]
  }

  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length === 0)
    return [[prefix || 'value', '{}']]

  const rows: Array<[string, string]> = []
  for (const [key, entry] of entries) {
    const fullKey = prefix ? `${prefix}.${key}` : key
    if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
      rows.push(...flattenEntries(entry, fullKey))
    }
    else {
      rows.push([fullKey, typeof entry === 'string' ? entry : JSON.stringify(entry)])
    }
  }
  return rows
}

/**
 * Format a resolved configuration view as a readable CLI table.
 */
export function formatConfigDisplay(result: ConfigShowResult): string {
  const heading = result.section ? `Config: ${result.section}` : 'Application Config'
  const sourceBadge = result.source === 'cache' ? green('CACHED') : dim('LIVE')

  if (result.value === null || typeof result.value !== 'object' || Array.isArray(result.value)) {
    const rendered = typeof result.value === 'string' ? result.value : JSON.stringify(result.value, null, 2)
    return `${bold(heading)} ${dim('(')}${sourceBadge}${dim(')')}\n${rendered}\n`
  }

  const rows = flattenEntries(result.value).map(([k, v]) => [cyan(k), v])
  return `${bold(heading)} ${dim('(')}${sourceBadge}${dim(')')}\n${formatTable(['Key', 'Value'], rows)}\n`
}

export function configCli(buddy: CLI): void {
  buddy
    .command('config:cache', 'Create a compiled configuration cache file for faster loading')
    .option('--output <path>', 'Custom path to write the compiled configuration cache')
    .option('--json', 'Output cache result as JSON', { default: false })
    .example('buddy config:cache')
    .example('buddy config:cache --output storage/framework/cache/config.json')
    .action(async (options: { output?: string, json?: boolean }) => {
      const perf = options.json ? undefined : await intro('buddy config:cache')

      try {
        const { awaitConfig, writeConfigCache } = await import('@stacksjs/config')
        await awaitConfig().catch(() => {})
        const written = writeConfigCache(undefined, options.output || undefined)

        if (options.json) {
          process.stdout.write(`${JSON.stringify({
            cached: true,
            path: written.path,
            sections: written.sections,
            bytes: written.bytes,
          }, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        log.success(`Configuration cached (${written.sections} section(s), ${written.bytes} bytes) at ${written.path}`)
        await outro('Configuration cached successfully', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to cache configuration:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('config:clear', 'Remove the compiled configuration cache file')
    .option('--path <path>', 'Custom path of the configuration cache file to remove')
    .option('--json', 'Output clear result as JSON', { default: false })
    .example('buddy config:clear')
    .action(async (options: { path?: string, json?: boolean }) => {
      const perf = options.json ? undefined : await intro('buddy config:clear')

      try {
        const { clearConfigCache, defaultConfigCachePath } = await import('@stacksjs/config')
        const target = options.path || defaultConfigCachePath()
        const cleared = clearConfigCache(options.path || undefined)

        if (options.json) {
          process.stdout.write(`${JSON.stringify({ cleared, path: target }, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        if (cleared)
          log.success(`Configuration cache cleared (${target}).`)
        else
          log.info('No configuration cache file was present.')

        await outro('Configuration cache clear complete', { startTime: perf, useSeconds: true })
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to clear configuration cache:', error)
        process.exit(ExitCode.FatalError)
      }
    })

  buddy
    .command('config:show [section]', 'Display live or cached application configuration (with secrets redacted)')
    .option('--json', 'Output configuration as JSON', { default: false })
    .example('buddy config:show')
    .example('buddy config:show app')
    .example('buddy config:show database.default --json')
    .action(async (section: string | undefined, options: { json?: boolean }) => {
      try {
        const result = await resolveConfigForShow(section)

        if (!result.found) {
          await log.error(`Configuration key "${section}" does not exist.`)
          process.exit(ExitCode.FatalError)
        }

        if (options.json) {
          process.stdout.write(`${JSON.stringify({
            source: result.source,
            ...(result.section ? { section: result.section } : {}),
            config: result.value,
          }, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        process.stdout.write(formatConfigDisplay(result))
        process.exit(ExitCode.Success)
      }
      catch (error) {
        await log.error('Failed to display configuration:', error)
        process.exit(ExitCode.FatalError)
      }
    })
}

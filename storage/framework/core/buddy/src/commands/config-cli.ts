import type { CLI } from '@stacksjs/types'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { bold, cyan, dim, formatTable, green, intro, log, outro } from '@stacksjs/cli'
import { packagedDefaultsRoot, projectPath } from '@stacksjs/path'
import { ExitCode } from '@stacksjs/types'
import { appIdentity, renderTemplate } from '../scaffold-app'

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
  const border = process.stdout.isTTY ? 'unicode' : 'compact'
  return `${bold(heading)} ${dim('(')}${sourceBadge}${dim(')')}\n${formatTable(['Key', 'Value'], rows, { border })}\n`
}

export interface PublishableConfigEntry {
  name: string
  file: string
  published: boolean
}

export interface PublishConfigOptions {
  names?: string[]
  all?: boolean
  force?: boolean
  dryRun?: boolean
  templateDir?: string
}

export interface PublishConfigResult {
  published: string[]
  skipped: string[]
  unknown: string[]
  dryRun: boolean
}

/**
 * Resolve the directory holding app-safe config templates for `buddy config:publish`.
 *
 * Prefers `node_modules/@stacksjs/defaults/project/config` (built into the
 * published package), falling back to the framework checkout's `defaults/scaffold/config`
 * when running inside a vendored/monorepo checkout.
 */
function resolveConfigTemplateDirs(root: string, overrideDir?: string): string[] {
  if (overrideDir)
    return existsSync(overrideDir) ? [overrideDir] : []

  const packaged = packagedDefaultsRoot(root)

  if (packaged) {
    const dir = join(packaged, 'project/config')
    if (existsSync(dir))
      return [dir]
  }

  // Fallback for framework/vendored checkouts where `@stacksjs/defaults` is unbuilt.
  const scaffoldDir = join(root, 'storage/framework/defaults/scaffold/config')
  const coreDefaultsConfig = join(root, 'storage/framework/core/defaults/project/config')
  if (existsSync(coreDefaultsConfig))
    return [coreDefaultsConfig]

  return existsSync(scaffoldDir) ? [scaffoldDir] : []
}

function normalizeConfigName(raw: string): string {
  return raw.trim().replace(/^config\//, '').replace(/\.ts$/, '')
}

/** List every config file `buddy config:publish` can stamp into `config/`. */
export function listPublishableConfigs(root: string = projectPath(), templateDir?: string): PublishableConfigEntry[] {
  const dirs = resolveConfigTemplateDirs(root, templateDir)
  const names = new Set<string>()

  for (const dir of dirs) {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.ts') || file === 'changelog.ts')
        continue

      names.add(file.slice(0, -'.ts'.length))
    }
  }

  return [...names].sort().map(name => ({
    name,
    file: `config/${name}.ts`,
    published: existsSync(join(root, 'config', `${name}.ts`)),
  }))
}

/**
 * Copy one or more app-safe config templates into `<root>/config/<name>.ts`,
 * rendering app identity placeholders (`__APP_NAME__`, `__APP_SLUG__`, etc.).
 * Existing files are skipped unless `force` is true.
 */
export function publishConfigFiles(root: string = projectPath(), options: PublishConfigOptions = {}): PublishConfigResult {
  const dirs = resolveConfigTemplateDirs(root, options.templateDir)
  const templateByName = new Map<string, string>()

  for (const dir of dirs) {
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.ts') || file === 'changelog.ts')
        continue

      templateByName.set(file.slice(0, -'.ts'.length), join(dir, file))
    }
  }

  const requested = options.all
    ? [...templateByName.keys()].sort()
    : (options.names ?? [])
        .flatMap(entry => entry.split(','))
        .map(normalizeConfigName)
        .filter(Boolean)

  const published: string[] = []
  const skipped: string[] = []
  const unknown: string[] = []
  const identity = appIdentity(root)
  const targetDir = join(root, 'config')

  for (const name of [...new Set(requested)]) {
    const source = templateByName.get(name)

    if (!source) {
      unknown.push(name)
      continue
    }

    const rel = `config/${name}.ts`
    const target = join(targetDir, `${name}.ts`)

    if (existsSync(target) && options.force !== true) {
      skipped.push(rel)
      continue
    }

    if (options.dryRun !== true) {
      mkdirSync(targetDir, { recursive: true })
      const contents = renderTemplate(readFileSync(source, 'utf8'), identity)
      writeFileSync(target, contents, 'utf8')
    }

    published.push(rel)
  }

  return { published, skipped, unknown, dryRun: options.dryRun === true }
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

  buddy
    .command('config:publish [name]', 'Publish one or more default configuration files into config/')
    .option('--list', 'List all publishable config files and whether each is already in config/', { default: false })
    .option('--all', 'Publish every missing default config file', { default: false })
    .option('--force', 'Overwrite existing files in config/', { default: false })
    .option('--dry-run', 'Show which files would be published without writing them', { default: false })
    .option('--json', 'Output publish result as JSON', { default: false })
    .example('buddy config:publish --list')
    .example('buddy config:publish maps')
    .example('buddy config:publish dns,socials --dry-run')
    .example('buddy config:publish --all')
    .action(async (name: string | undefined, options: { list?: boolean, all?: boolean, force?: boolean, dryRun?: boolean, json?: boolean }) => {
      const root = projectPath()
      const entries = listPublishableConfigs(root)

      if (entries.length === 0) {
        await log.error('No publishable config templates found. Install `@stacksjs/defaults` first (`bun install`).')
        process.exit(ExitCode.FatalError)
      }

      if (options.list || (!name && !options.all)) {
        if (options.json) {
          process.stdout.write(`${JSON.stringify({ configs: entries }, null, 2)}\n`)
          process.exit(ExitCode.Success)
        }

        const rows = entries.map(entry => [
          cyan(entry.name),
          entry.file,
          entry.published ? green('published') : dim('framework default'),
        ])
        const border = process.stdout.isTTY ? 'unicode' : 'compact'
        process.stdout.write(`${bold('Publishable configuration files')}\n${formatTable(['Name', 'File', 'Status'], rows, { border })}\n`)
        if (!options.list)
          await log.info('Run `./buddy config:publish <name>` (or `--all`) to copy a config file into `config/`.')
        process.exit(ExitCode.Success)
      }

      const result = publishConfigFiles(root, {
        names: name ? [name] : undefined,
        all: Boolean(options.all),
        force: Boolean(options.force),
        dryRun: Boolean(options.dryRun),
      })

      if (options.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
        process.exit(result.unknown.length > 0 ? ExitCode.InvalidArgument : ExitCode.Success)
      }

      if (result.unknown.length > 0) {
        await log.error(`Unknown config file(s): ${result.unknown.join(', ')}. Run \`./buddy config:publish --list\` to see available names.`)
        process.exit(ExitCode.InvalidArgument)
      }

      for (const file of result.published)
        await log.success(result.dryRun ? `Would publish ${file}` : `Published ${file}`)
      for (const file of result.skipped)
        await log.info(`Skipped ${file} (already exists; pass --force to overwrite)`)
      if (result.published.length === 0 && result.skipped.length === 0)
        await log.info('All configuration files are already published.')

      process.exit(ExitCode.Success)
    })
}

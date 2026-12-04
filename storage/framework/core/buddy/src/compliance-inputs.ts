/**
 * What `buddy compliance:check` reads, gathered from the project it runs in
 * (stacksjs/stacks#3600).
 *
 * Each value comes from the code that acts on it, so a check reports what the
 * app does rather than a second reading of its config: the views server's own
 * header resolver, the logger's own retention rules, the backup command's own
 * destination parser, the env scanner `buddy env:check` runs, and the model
 * registry the API routes load.
 */
import type { ComplianceInputs } from '@stacksjs/compliance'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import process from 'node:process'

type Loose = Record<string, any>

async function headers(config: Loose): Promise<ComplianceInputs['headers']> {
  const { resolveViewSecurityRules } = await import('@stacksjs/server/security-headers')
  const security = config.server?.security
  const rules = resolveViewSecurityRules(security, config.app?.url)
  return {
    hsts: rules.hsts ?? null,
    hstsTurnedOff: security?.hsts === false,
    crossOriginOpenerPolicy: rules.crossOriginOpenerPolicy ?? null,
    permissionsPolicy: rules.permissionsPolicy ?? null,
    csp: !rules.csp ? 'off' : rules.csp.reportOnly ? 'report-only' : 'enforced',
  }
}

function database(config: Loose): ComplianceInputs['database'] {
  const driver = String(config.database?.default ?? 'sqlite')
  const connection: Loose = config.database?.connections?.[driver] ?? {}
  // Read the way bun-query-builder reads it: the raw env, as a string.
  const ssl = process.env.DB_SSL === 'true' || process.env.DB_SSL === '1'
  const url = driver === 'turso' ? connection.url : driver === 'dynamodb' ? connection.endpoint : undefined
  return { driver, host: typeof connection.host === 'string' ? connection.host : undefined, url: typeof url === 'string' ? url : undefined, ssl }
}

async function backup(config: Loose, root: string, now: Date): Promise<ComplianceInputs['backup']> {
  const { isBackupFileName, resolveBackupDestination, resolveBackupDir } = await import('./database-backup')
  const { resolveBackupKey } = await import('./backup-encryption')
  const { newestTestableDump, RECEIPTS_DIR } = await import('./restore-test')
  const message = (error: unknown): string => error instanceof Error ? error.message : String(error)

  const configured = process.env.DB_BACKUP_DESTINATION ?? config.database?.backups?.destination
  let destination: Pick<ComplianceInputs['backup'], 'destination' | 'invalid'>
  try {
    destination = { destination: resolveBackupDestination(config.database, process.env) ? String(configured).trim() : null }
  }
  catch (error) {
    destination = { destination: String(configured).trim(), invalid: message(error) }
  }

  let key: Pick<ComplianceInputs['backup'], 'key' | 'keyInvalid'>
  try {
    const resolved = resolveBackupKey(config.database, process.env)
    key = { key: resolved ? { id: resolved.id } : null }
  }
  catch (error) {
    key = { key: null, keyInvalid: message(error) }
  }

  const configuredDir = resolveBackupDir(config.database, process.env)
  const dir = isAbsolute(configuredDir) ? configuredDir : join(root, configuredDir)
  const entries = (path: string): string[] => existsSync(path) ? readdirSync(path) : []

  let last: ComplianceInputs['backup']['last'] = null
  try {
    const found = await newestTestableDump(dir, entries(dir).filter(isBackupFileName))
    if (found) {
      const { manifest } = found
      last = {
        file: manifest.file,
        createdAt: manifest.createdAt,
        ageHours: Math.round((now.getTime() - Date.parse(manifest.createdAt)) / 360_000) / 10,
        encrypted: manifest.encrypted,
        tables: Object.keys(manifest.tables).length,
        rows: Object.values(manifest.tables).reduce((sum, count) => sum + count, 0),
      }
    }
  }
  catch {
    // A manifest this version cannot read is no evidence of a backup.
  }

  let lastRestoreTest: ComplianceInputs['backup']['lastRestoreTest'] = null
  const receipts = join(dir, RECEIPTS_DIR)
  for (const file of entries(receipts).filter(entry => entry.endsWith('.json')).sort().reverse()) {
    try {
      const receipt = JSON.parse(readFileSync(join(receipts, file), 'utf8')) as { testedAt?: unknown, passed?: unknown, problems?: unknown }
      if (typeof receipt.testedAt !== 'string' || typeof receipt.passed !== 'boolean')
        continue
      lastRestoreTest = {
        file,
        testedAt: receipt.testedAt,
        ageDays: Math.floor((now.getTime() - Date.parse(receipt.testedAt)) / 86_400_000),
        passed: receipt.passed,
        problems: Array.isArray(receipt.problems) ? receipt.problems.map(String) : [],
      }
      break
    }
    catch {
      // Not a receipt: the next newest may be.
    }
  }

  return { ...destination, ...key, dir, last, lastRestoreTest }
}

/** Every loaded model with `useAuth`, the way the ORM decides what loads. */
async function identityModels(root: string): Promise<ComplianceInputs['identityModels']> {
  const { loadModelRegistry } = await import('@stacksjs/orm/model-registry')
  const { frameworkModelFeature } = await import('@stacksjs/orm')
  const { feature } = await import('@stacksjs/config')
  const { path } = await import('@stacksjs/path')
  const models = await loadModelRegistry({ defaultsRoot: path.defaultsPath('app/Models'), userRoot: join(root, 'app/Models') })

  return Object.values(models)
    .filter((model: Loose) => model.traits?.useAuth)
    .filter((model: Loose) => {
      // A framework model whose feature is off never loads, so its table holds no accounts.
      const gate = frameworkModelFeature(model.name)
      return gate === undefined || feature(gate)
    })
    .map((model: Loose) => ({ name: String(model.name), audit: Boolean(model.traits.useAudit), activityLog: Boolean(model.traits.useActivityLog) }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/** Each committed env file and its secret-shaped plaintext keys, or null outside git. */
async function committedEnv(root: string): Promise<ComplianceInputs['committedEnv']> {
  const listed = Bun.spawnSync(['git', 'ls-files'], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
  if (listed.exitCode !== 0) return null

  const { plaintextSecrets, trackedEnvFiles } = await import('@stacksjs/env')
  const { parseEnvAssignments } = await import('./commands/env')
  const read = (file: string): Record<string, string> => {
    try { return parseEnvAssignments(readFileSync(join(root, file), 'utf8')) }
    catch { return {} }
  }
  // `.env.example` is the project's own statement of what a placeholder is.
  const placeholders = read('.env.example')

  return trackedEnvFiles(listed.stdout.toString()).map(file => ({
    file,
    plaintext: plaintextSecrets(read(file), { placeholders }).map(finding => finding.key),
  }))
}

/** Gather everything the checks read, from the project at `root`. */
export async function gatherComplianceInputs(root: string): Promise<ComplianceInputs> {
  const { config, overridesReady } = await import('@stacksjs/config')
  await overridesReady
  const settings = config as unknown as Loose
  const { resolveAuditRetentionDays, resolveRetentionDays } = await import('@stacksjs/logging/retention')

  return {
    app: { key: String(settings.app?.key ?? ''), url: String(settings.app?.url ?? '') },
    headers: await headers(settings),
    database: database(settings),
    auth: { idleTimeoutMs: Number(settings.auth?.idleTimeout ?? 0) || 0 },
    identityModels: await identityModels(root),
    backup: await backup(settings, root, new Date()),
    logRetentionDays: resolveRetentionDays({ env: process.env.LOG_RETENTION_DAYS, cfg: settings.logging?.retentionDays }),
    // What the daily audit prune uses: the app's profile, not a --profile override.
    auditRetentionDays: await resolveAuditRetentionDays({ env: process.env.AUDIT_RETENTION_DAYS, cfg: settings.logging?.auditRetentionDays }),
    committedEnv: await committedEnv(root),
  }
}

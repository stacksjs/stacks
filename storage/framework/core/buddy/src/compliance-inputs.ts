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
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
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

async function backup(config: Loose): Promise<ComplianceInputs['backup']> {
  const { resolveBackupDestination } = await import('./database-backup')
  const configured = process.env.DB_BACKUP_DESTINATION ?? config.database?.backups?.destination
  try {
    return { destination: resolveBackupDestination(config.database, process.env) ? String(configured).trim() : null }
  }
  catch (error) {
    return { destination: String(configured).trim(), invalid: error instanceof Error ? error.message : String(error) }
  }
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
    backup: await backup(settings),
    logRetentionDays: resolveRetentionDays({ env: process.env.LOG_RETENTION_DAYS, cfg: settings.logging?.retentionDays }),
    // What the daily audit prune uses: the app's profile, not a --profile override.
    auditRetentionDays: await resolveAuditRetentionDays({ env: process.env.AUDIT_RETENTION_DAYS, cfg: settings.logging?.auditRetentionDays }),
    committedEnv: await committedEnv(root),
  }
}

/**
 * What `buddy compliance:check` reads, gathered from the project it runs in
 * (stacksjs/stacks#3600).
 *
 * Each value comes from the code that acts on it, so a check reports what the
 * app does rather than a second reading of its config: the views server's and
 * the router's own header resolvers, the database package's TLS rule, the
 * logger's own retention rules, the backup command's own destination parser,
 * the env scanner `buddy env:check` runs, the model registry the API routes
 * load, and the auth package's own count of the API keys in use.
 */
import type { CloudComplianceInputs, ComplianceInputs } from '@stacksjs/compliance'
import type { BackupManifest } from './backup-manifest'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative } from 'node:path'
import process from 'node:process'

export interface ComplianceSettings {
  app?: { name?: unknown, url?: unknown, key?: unknown, env?: unknown }
  server?: { security?: Record<string, unknown> & { hsts?: unknown } }
  database?: Record<string, unknown> & {
    default?: unknown
    connections?: Record<string, Record<string, unknown> | undefined>
    backups?: { destination?: unknown }
  }
  auth?: Record<string, unknown> & {
    tokenExpiry?: unknown
    refreshTokenExpiry?: unknown
    passkeys?: { enabled?: unknown }
    magicLink?: { enabled?: unknown, expire?: unknown }
    passwordReset?: { expire?: unknown, throttle?: unknown }
  }
  logging?: Record<string, unknown> & {
    scrub?: unknown
    retentionDays?: unknown
    auditRetentionDays?: unknown
    activityRetentionDays?: unknown
    requestRetentionDays?: unknown
  }
}

export interface ComplianceModelDef {
  name: unknown
  _isStacksModel?: boolean
  attributes?: Record<string, {
    sensitive?: boolean
    encrypted?: boolean
    hidden?: boolean
    personal?: unknown
    validation?: { rule?: { rules?: Array<{ name?: string, params?: Record<string, unknown> }> } }
  }>
  set?: {
    password?: (input: { password: string }) => unknown
  }
  traits?: {
    useAuth?: unknown
    useAudit?: unknown
    useActivityLog?: unknown
    useSearch?: unknown
  }
}

async function headers(config: ComplianceSettings): Promise<ComplianceInputs['headers']> {
  const { resolveViewSecurityRules } = await import('@stacksjs/server/security-headers')
  const { jsonResponseCsp } = await import('@stacksjs/router/security-headers')
  const { securityHeadersDisabled } = await import('@stacksjs/config')
  const security = config.server?.security
  const rules = resolveViewSecurityRules(
    security as Parameters<typeof resolveViewSecurityRules>[0],
    typeof config.app?.url === 'string' ? config.app.url : undefined,
  )
  // The switch both servers read, and whether the profile ignores it here (stacksjs/stacks#3616).
  const disabled = securityHeadersDisabled()
  return {
    hsts: rules.hsts ?? null,
    hstsTurnedOff: security?.hsts === false,
    crossOriginOpenerPolicy: rules.crossOriginOpenerPolicy ?? null,
    permissionsPolicy: rules.permissionsPolicy ?? null,
    csp: !rules.csp ? 'off' : rules.csp.reportOnly ? 'report-only' : 'enforced',
    apiCsp: jsonResponseCsp(),
    disabled,
    disableIgnored: !disabled && process.env.STACKS_SECURITY_HEADERS_DISABLE === 'true',
  }
}

async function database(config: ComplianceSettings): Promise<ComplianceInputs['database']> {
  const driver = String(config.database?.default ?? 'sqlite')
  const connection: Record<string, unknown> = config.database?.connections?.[driver] ?? {}
  const host = typeof connection.host === 'string' ? connection.host : undefined
  const url = driver === 'turso' ? connection.url : driver === 'dynamodb' ? connection.endpoint : undefined

  // What the app's connection does, by the rule its connections follow
  // (stacksjs/stacks#3616): DB_SSL, or the compliance profile where the app
  // is deployed. The refusal is the one a server stops on at boot, replicas
  // included.
  const { assertDatabaseTlsAtBoot, resolveDatabaseTls } = await import('@stacksjs/database')
  let tlsRefusal: string | undefined

  try {
    await assertDatabaseTlsAtBoot()
  }
  catch (error) {
    tlsRefusal = error instanceof Error ? error.message : String(error)
  }

  return {
    driver,
    host,
    url: typeof url === 'string' ? url : undefined,
    ssl: resolveDatabaseTls({ driver, host }).ssl,
    // A DB_SSL that turned TLS off would be refused: the profile holds this connection to TLS.
    tlsRequired: resolveDatabaseTls({ driver, host }, { ssl: 'false' }).refusal !== null,
    ...(tlsRefusal ? { tlsRefusal } : {}),
  }
}

/** How long the API keys may take to count before a person is asked to confirm them instead. */
const API_KEY_COUNT_TIMEOUT_MS = 5000

/**
 * The API keys in the app's database still in use (stacksjs/stacks#3607),
 * counted by the auth package's own reading of a key's life. Where they
 * cannot be counted, as in a CI job with no database or with one that does
 * not answer in time, the reason is reported and a person confirms them. A
 * SQLite database that does not exist is not created by looking for it.
 */
async function apiKeys(root: string): Promise<ComplianceInputs['apiKeys']> {
  try {
    const { ensureDatabaseConfigLoaded, fetchSqliteFile, resolvedDatabaseConfig } = await import('@stacksjs/database')
    await ensureDatabaseConfigLoaded()

    if (resolvedDatabaseConfig().driver === 'sqlite') {
      const file = fetchSqliteFile()

      if (!existsSync(file)) {
        const shown = relative(root, file)
        return { unreadable: `There is no SQLite database at ${shown && !shown.startsWith('..') && !isAbsolute(shown) ? shown : file}.` }
      }
    }

    const { apiKeysInUse } = await import('@stacksjs/auth/api-keys')
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`The database did not answer within ${API_KEY_COUNT_TIMEOUT_MS / 1000} seconds.`)), API_KEY_COUNT_TIMEOUT_MS)
    })

    try {
      return await Promise.race([apiKeysInUse(), late])
    }
    finally {
      clearTimeout(timer)
    }
  }
  catch (error) {
    return { unreadable: error instanceof Error ? error.message : String(error) }
  }
}

/** A restore-test receipt as written, with the two fields the checks rely on known to be there. */
export type ReadRestoreTestReceipt = Record<string, unknown> & { testedAt: string, passed: boolean }

/**
 * Where dumps are kept, the newest dump there with a manifest, and the newest
 * restore-test receipt, each read whole. `compliance:check` reports their age;
 * `compliance:evidence` writes them out.
 */
export async function newestBackupRecords(config: ComplianceSettings, root: string): Promise<{ dir: string, dump: BackupManifest | null, receipt: { file: string, body: ReadRestoreTestReceipt } | null }> {
  const { isBackupFileName, resolveBackupDir } = await import('./database-backup')
  const { newestTestableDump, RECEIPTS_DIR } = await import('./restore-test')

  const configuredDir = resolveBackupDir(config.database as Parameters<typeof resolveBackupDir>[0], process.env)
  const dir = isAbsolute(configuredDir) ? configuredDir : join(root, configuredDir)
  const entries = (path: string): string[] => existsSync(path) ? readdirSync(path) : []

  let dump: BackupManifest | null = null

  try {
    dump = (await newestTestableDump(dir, entries(dir).filter(isBackupFileName)))?.manifest ?? null
  }
  catch {
    // A manifest this version cannot read is no evidence of a backup.
  }

  let receipt: { file: string, body: ReadRestoreTestReceipt } | null = null
  const receipts = join(dir, RECEIPTS_DIR)

  for (const file of entries(receipts).filter(entry => entry.endsWith('.json')).sort().reverse()) {
    try {
      const body = JSON.parse(readFileSync(join(receipts, file), 'utf8')) as Record<string, unknown>
      if (typeof body.testedAt !== 'string' || typeof body.passed !== 'boolean')
        continue

      receipt = { file, body: body as ReadRestoreTestReceipt }
      break
    }
    catch {
      // Not a receipt: the next newest may be.
    }
  }

  return { dir, dump, receipt }
}

async function backup(config: ComplianceSettings, root: string, now: Date): Promise<ComplianceInputs['backup']> {
  const { resolveBackupDestination } = await import('./database-backup')
  const { resolveBackupKey } = await import('./backup-encryption')
  const message = (error: unknown): string => error instanceof Error ? error.message : String(error)

  const configured = process.env.DB_BACKUP_DESTINATION ?? config.database?.backups?.destination
  let destination: Pick<ComplianceInputs['backup'], 'destination' | 'invalid'>

  try {
    destination = { destination: resolveBackupDestination(config.database as Parameters<typeof resolveBackupDestination>[0], process.env) ? String(configured).trim() : null }
  }
  catch (error) {
    destination = { destination: String(configured).trim(), invalid: message(error) }
  }

  let key: Pick<ComplianceInputs['backup'], 'key' | 'keyInvalid'>

  try {
    const resolved = resolveBackupKey(config.database as Parameters<typeof resolveBackupKey>[0], process.env)
    key = { key: resolved ? { id: resolved.id } : null }
  }
  catch (error) {
    key = { key: null, keyInvalid: message(error) }
  }

  const { dir, dump, receipt } = await newestBackupRecords(config, root)
  const last: ComplianceInputs['backup']['last'] = dump && {
    file: dump.file,
    createdAt: dump.createdAt,
    ageHours: Math.round((now.getTime() - Date.parse(dump.createdAt)) / 360_000) / 10,
    encrypted: dump.encrypted,
    tables: Object.keys(dump.tables).length,
    rows: Object.values(dump.tables).reduce((sum, count) => sum + count, 0),
  }
  const lastRestoreTest: ComplianceInputs['backup']['lastRestoreTest'] = receipt && {
    file: receipt.file,
    testedAt: receipt.body.testedAt,
    ageDays: Math.floor((now.getTime() - Date.parse(receipt.body.testedAt)) / 86_400_000),
    passed: receipt.body.passed,
    problems: Array.isArray(receipt.body.problems) ? receipt.body.problems.map(String) : [],
  }

  return { ...destination, ...key, dir, last, lastRestoreTest }
}

/** Every enabled model, with app definitions taking precedence as they do at boot. */
async function loadComplianceModels(root: string): Promise<ComplianceModelDef[]> {
  const { loadEveryModel } = await import('@stacksjs/orm/model-registry')
  const { frameworkModelFeature } = await import('@stacksjs/orm')
  const { feature } = await import('@stacksjs/config')
  const { path } = await import('@stacksjs/path')
  const models = await loadEveryModel({ defaultsRoot: path.defaultsPath('app/Models'), userRoot: join(root, 'app/Models') })

  return (Object.values(models) as unknown as ComplianceModelDef[])
    .filter((model) => {
      // A framework model whose feature is off never loads, so its table holds no accounts.
      const gate = frameworkModelFeature(String(model.name))
      return gate === undefined || feature(gate)
    })
    .sort((a, b) => String(a.name).localeCompare(String(b.name)))
}

/** Every loaded model with `useAuth`, used by the authentication evidence collector. */
export async function loadIdentityModels(root: string): Promise<ComplianceModelDef[]> {
  return (await loadComplianceModels(root)).filter(model => model.traits?.useAuth)
}

async function identityModels(models: ComplianceModelDef[]): Promise<ComplianceInputs['identityModels']> {
  const { resolveAuditOptions } = await import('@stacksjs/orm/traits/audit')
  return models.filter(model => model.traits?.useAuth).map((model) => {
    const audit = model.traits?.useAudit
    return {
      name: String(model.name),
      audit: Boolean(audit) && resolveAuditOptions(audit as Parameters<typeof resolveAuditOptions>[0]).enabled?.() !== false,
      activityLog: Boolean(model.traits?.useActivityLog),
    }
  })
}

async function sensitiveFields(models: ComplianceModelDef[], scrubEnabled: boolean): Promise<ComplianceInputs['sensitiveFields']> {
  const { auditsModelReads } = await import('@stacksjs/orm/traits/audit')
  const { isScrubField } = await import('@stacksjs/logging')
  return models.flatMap(model =>
    Object.entries(model.attributes ?? {}).sort(([a], [b]) => a.localeCompare(b)).flatMap(([field, attribute]) => {
      const flags = attribute as { sensitive?: boolean, encrypted?: boolean, hidden?: boolean, personal?: unknown }
      if (!flags?.sensitive)
        return []

      return [{
        model: String(model.name),
        field,
        encrypted: flags.encrypted === true,
        hidden: flags.hidden === true,
        personal: Boolean(flags.personal),
        readAudited: auditsModelReads(model as Parameters<typeof auditsModelReads>[0]),
        searchExcluded: model._isStacksModel === true || !model.traits?.useSearch,
        logRedacted: scrubEnabled && isScrubField(field),
      }]
    }),
  )
}

/**
 * Resolve GDPR personal-data model declarations and compare any committed
 * Article 30 processing register (`database/processing-register.md` or `.json`)
 * against the rendered output of `buddy gdpr:register`.
 */
async function gdprDeclarations(root: string): Promise<ComplianceInputs['gdpr']> {
  const { buildProcessingRegister, gdprRetentionDefaults, loadGdprModels, renderProcessingRegister, resolveGdprPlan } = await import('@stacksjs/orm')
  const plan = resolveGdprPlan(await loadGdprModels(), { retentionDefaults: await gdprRetentionDefaults() })
  const withoutLawfulBasis = plan.models
    .filter(model => !model.basis || !model.purpose)
    .map(model => model.model)
  const withRetention = plan.models.filter(model => model.retention !== null).length

  const mdRel = 'database/processing-register.md'
  const jsonRel = 'database/processing-register.json'
  const mdPath = join(root, mdRel)
  const jsonPath = join(root, jsonRel)
  const existing = existsSync(mdPath)
    ? { rel: mdRel, abs: mdPath, format: 'markdown' as const }
    : existsSync(jsonPath)
      ? { rel: jsonRel, abs: jsonPath, format: 'json' as const }
      : null

  if (plan.problems.length > 0) {
    return {
      models: plan.models.length,
      problems: plan.problems,
      withoutLawfulBasis,
      withRetention,
      register: {
        file: existing?.rel ?? null,
        fresh: false,
        error: `GDPR declarations have ${plan.problems.length} problem(s) preventing register generation.`,
      },
    }
  }

  let fresh = false

  if (existing) {
    const rendered = renderProcessingRegister(buildProcessingRegister(plan), existing.format)
    const onDisk = readFileSync(existing.abs, 'utf8')
    fresh = onDisk === rendered
  }

  return {
    models: plan.models.length,
    problems: [],
    withoutLawfulBasis,
    withRetention,
    register: {
      file: existing?.rel ?? null,
      fresh,
    },
  }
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

/** Options controlling which optional checks `gatherComplianceInputs` collects. */
export interface GatherComplianceOptions {
  /** Also synthesize the AWS CloudFormation template from `config/cloud.ts` (`--cloud`). */
  readonly cloud?: boolean
  /** Stack environment to synthesize when `cloud` is true. Defaults to `'production'`. */
  readonly environment?: 'production' | 'staging' | 'development'
}

/**
 * Synthesize the project's AWS CloudFormation stack from `config/cloud.ts`
 * with its compliance profile defaults applied (stacksjs/stacks#3619).
 */
async function gatherCloudComplianceInputs(
  root: string,
  environment: 'production' | 'staging' | 'development' = 'production',
): Promise<CloudComplianceInputs> {
  const file = join(root, 'config/cloud.ts')
  if (!existsSync(file))
    return { environment, synthesisError: 'No config/cloud.ts file found in this project.' }

  try {
    const mod = await import(file) as { tsCloud?: Record<string, unknown> & { environments?: Record<string, unknown> } }
    const { declaredEnvironmentName, withDeployedEnvironmentNames } = await import('@stacksjs/env/environment-names')
    const raw = withDeployedEnvironmentNames(mod.tsCloud)
    if (!raw || typeof raw !== 'object')
      return { environment, synthesisError: 'config/cloud.ts does not export `tsCloud`.' }

    // As the project declares it: `stage` is deployed, and named, as `stage`.
    const name = declaredEnvironmentName(environment, Object.keys(raw.environments ?? {})) as typeof environment
    const cloudConfig = raw.environments?.[name]
      ? raw
      : { ...raw, environments: { ...raw.environments, [environment]: { type: environment } } }

    const [{ InfrastructureGenerator }, { withComplianceDefaults }] = await Promise.all([
      import('@stacksjs/ts-cloud'),
      import('@stacksjs/cloud'),
    ])
    const generator = new InfrastructureGenerator({ config: withComplianceDefaults(cloudConfig as unknown as Parameters<typeof withComplianceDefaults>[0]), environment: name })
    const template = JSON.parse(generator.generate().toJSON()) as Record<string, unknown>
    return { environment, template }
  }
  catch (error) {
    return { environment, synthesisError: error instanceof Error ? error.message : String(error) }
  }
}

/** Gather everything the checks read, from the project at `root`. */
export async function gatherComplianceInputs(root: string, options: GatherComplianceOptions = {}): Promise<ComplianceInputs> {
  const { config, overridesReady } = await import('@stacksjs/config')
  await overridesReady
  const settings = config as unknown as ComplianceSettings
  const { resolveAuditRetentionDays, resolveRetentionDays } = await import('@stacksjs/logging/retention')
  const { idleTimeoutMs, sessionLifetimeMs } = await import('@stacksjs/auth/session-policy')
  const { mfaRequirement } = await import('@stacksjs/auth/mfa-policy')
  // A misspelt requirement throws where it is read; here it is a failed check.
  let mfaRequired: boolean | { roles: string[] } = false
  let mfaInvalid: string | undefined

  try {
    mfaRequired = mfaRequirement()
  }
  catch (error) {
    mfaInvalid = error instanceof Error ? error.message : String(error)
  }
  // The password policy, the same way (stacksjs/stacks#3604). Read from
  // config alone: nothing here asks the breach range service anything.
  const { passwordPolicy } = await import('@stacksjs/auth/password-policy')
  let policy: ComplianceInputs['auth']['passwordPolicy'] = { minLength: 8, breached: false, history: 0 }
  let passwordPolicyInvalid: string | undefined

  try {
    const read = passwordPolicy(settings.auth as Parameters<typeof passwordPolicy>[0])
    policy = { minLength: read.minLength, breached: read.breached === false ? false : new URL(read.breached.endpoint).host, history: read.history }
  }
  catch (error) {
    passwordPolicyInvalid = error instanceof Error ? error.message : String(error)
  }
  // What the logger redacts, read the way it applies config/logging.ts
  // (stacksjs/stacks#3612).
  const { readScrubSettings } = await import('@stacksjs/logging/scrub')
  const scrub = readScrubSettings(settings.logging?.scrub as Parameters<typeof readScrubSettings>[0])
  // The longest an API key may live, the same way (stacksjs/stacks#3607).
  const { apiKeyMaxLifetimeMs } = await import('@stacksjs/auth/api-key-policy')
  let apiKeyMaxLifetime = 0
  let apiKeyMaxLifetimeInvalid: string | undefined

  try {
    apiKeyMaxLifetime = apiKeyMaxLifetimeMs(settings.auth as Parameters<typeof apiKeyMaxLifetimeMs>[0])
  }
  catch (error) {
    apiKeyMaxLifetimeInvalid = error instanceof Error ? error.message : String(error)
  }

  const models = await loadComplianceModels(root)
  return {
    app: { key: String(settings.app?.key ?? ''), url: String(settings.app?.url ?? '') },
    headers: await headers(settings),
    database: await database(settings),
    // What the app enforces: config/auth.ts, else its profile (stacksjs/stacks#3602).
    // Who must have a second factor, the same way (stacksjs/stacks#3601),
    // what a new password must meet (stacksjs/stacks#3604), and how long
    // an API key may live (stacksjs/stacks#3607).
    auth: {
      idleTimeoutMs: idleTimeoutMs(settings.auth as Parameters<typeof idleTimeoutMs>[0]),
      sessionLifetimeMs: sessionLifetimeMs(settings.auth as Parameters<typeof sessionLifetimeMs>[0]),
      mfaRequired,
      ...(mfaInvalid ? { mfaInvalid } : {}),
      passwordPolicy: policy,
      ...(passwordPolicyInvalid ? { passwordPolicyInvalid } : {}),
      apiKeyMaxLifetimeMs: apiKeyMaxLifetime,
      ...(apiKeyMaxLifetimeInvalid ? { apiKeyMaxLifetimeInvalid } : {}),
    },
    apiKeys: await apiKeys(root),
    identityModels: await identityModels(models),
    sensitiveFields: await sensitiveFields(models, scrub.enabled),
    gdpr: await gdprDeclarations(root),
    backup: await backup(settings, root, new Date()),
    logRedaction: { enabled: scrub.enabled, keys: scrub.keys.map(String), ignored: scrub.ignored },
    logRetentionDays: resolveRetentionDays({ env: process.env.LOG_RETENTION_DAYS, cfg: settings.logging?.retentionDays as number | undefined }),
    // What the daily audit prune uses: the app's profile, not a --profile override.
    auditRetentionDays: await resolveAuditRetentionDays({ env: process.env.AUDIT_RETENTION_DAYS, cfg: settings.logging?.auditRetentionDays as number | undefined }),
    committedEnv: await committedEnv(root),
    ...(options.cloud ? { cloud: await gatherCloudComplianceInputs(root, options.environment ?? 'production') } : {}),
  }
}

/**
 * `buddy make:hq-service <name>`: the service side of an HQ app
 * (stacksjs/stacks#3563).
 *
 * `@stacksjs/hq/service` owns the connect protocol: codes, their hashes at
 * rest, the sealed grant, the confirmation code and the usage report. What it
 * cannot own is what a connect means in a given service: whose project, which
 * keys, what is metered. Every HQ app used to hand-write that part, and the
 * same five files came out each time. This writes them:
 *
 * - `app/Hq/adapter.ts`: the `HqServiceAdapter`, with no database in it, over
 *   a `ProjectStore`, plus an in-memory store for tests;
 * - `app/Hq/service.ts`: the adapter wired to the app's database, Stacks API
 *   keys (ingest and read scopes) and an HQ usage counter;
 * - `routes/hq.ts`: the connect, poll, usage, describe and approve routes, each
 *   with a rate limit, registered in `app/Routes.ts` at the root;
 * - `resources/views/cli/connect.stx`: the approve page, which asks for the
 *   confirmation code from the terminal and never shows it;
 * - a migration with the connect-code, project and usage-counter tables, the
 *   first and last from the package's own schema functions;
 * - `tests/hq-service.test.ts`: the package's contract suite against the
 *   adapter with in-memory stores.
 *
 * A file the app already has is kept unless `force` is set.
 */

import type { SqlDialect } from '@stacksjs/hq/meter'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { usageCountersMigrationSql } from '@stacksjs/hq/meter'
import { connectCodesMigrationSql } from '@stacksjs/hq/service'

export interface MakeHqServiceOptions {
  /** The app's root. */
  projectRoot: string
  /** The service's name: lowercase letters and digits, `mapshq`. */
  name: string
  /** The dialect the migration is written in. */
  dialect: SqlDialect
  /** Where the app's migrations live. Defaults to `database/migrations`. */
  migrationsDir?: string
  force?: boolean
  dryRun?: boolean
  /** Prefix of the migration's file name. Defaults to `Date.now()`, as `make:migration` names them. */
  timestamp?: number
}

export interface MakeHqServiceResult {
  /** Paths relative to the project root. */
  written: string[]
  kept: string[]
  /** Whether `app/Routes.ts` gained the `hq` entry (or would, on a dry run). */
  registeredRoutes: boolean
}

export const HQ_SERVICE_NAME: RegExp = /^[a-z][a-z0-9]{1,30}$/

/** The migration's name after its timestamp; a corpus holding one is not given another. */
export const HQ_MIGRATION_SUFFIX = '-create-hq-service-tables.sql'

function pascal(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1)
}

export function hqServiceFiles(name: string, dialect: SqlDialect): Record<string, string> {
  if (!HQ_SERVICE_NAME.test(name))
    throw new Error(`"${name}" is not a service name: use lowercase letters and digits, starting with a letter (mapshq).`)
  return {
    'app/Hq/adapter.ts': adapterTemplate(name),
    'app/Hq/service.ts': serviceTemplate(name),
    'app/Actions/Hq/StartConnectAction.ts': startConnectActionTemplate(),
    'app/Actions/Hq/PollConnectAction.ts': pollConnectActionTemplate(),
    'app/Actions/Hq/UsageAction.ts': usageActionTemplate(),
    'app/Actions/Hq/DescribeConnectAction.ts': describeConnectActionTemplate(),
    'app/Actions/Hq/ApproveConnectAction.ts': approveConnectActionTemplate(),
    'routes/hq.ts': routesTemplate(name),
    'resources/views/cli/connect.stx': connectViewTemplate(name),
    'tests/hq-service.test.ts': testTemplate(name),
    [`database/migrations/{timestamp}${HQ_MIGRATION_SUFFIX}`]: migrationTemplate(dialect),
  }
}

export function makeHqService(options: MakeHqServiceOptions): MakeHqServiceResult {
  const files = hqServiceFiles(options.name, options.dialect)
  const migrationsDir = options.migrationsDir ?? join(options.projectRoot, 'database/migrations')
  const existingMigration = existsSync(migrationsDir)
    ? readdirSync(migrationsDir).find(file => file.endsWith(HQ_MIGRATION_SUFFIX))
    : undefined
  const result: MakeHqServiceResult = { written: [], kept: [], registeredRoutes: false }

  for (const [path, content] of Object.entries(files)) {
    let target: string
    if (path.startsWith('database/migrations/')) {
      // One migration per app, whatever its timestamp: a second would only
      // repeat `CREATE TABLE IF NOT EXISTS` under a new name.
      const file = existingMigration ?? `${options.timestamp ?? Date.now()}${HQ_MIGRATION_SUFFIX}`
      target = join(migrationsDir, file)
    }
    else {
      target = join(options.projectRoot, path)
    }
    const shown = relative(options.projectRoot, target)

    if (existsSync(target) && !options.force) {
      result.kept.push(shown)
      continue
    }
    result.written.push(shown)
    if (!options.dryRun) {
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content)
    }
  }

  result.registeredRoutes = registerHqRoutes(options.projectRoot, options.dryRun === true)
  return result
}

/**
 * Mount `routes/hq.ts` at the root in `app/Routes.ts`: the CLI and the
 * package both speak `/api/cli/connect`, so it cannot sit under a prefix.
 *
 * An app whose registry is still the framework's re-export gets one that
 * spreads the defaults and adds the entry, so later framework entries still
 * reach it. One that already names `hq` is left alone.
 */
export function registerHqRoutes(projectRoot: string, dryRun = false): boolean {
  const file = join(projectRoot, 'app/Routes.ts')
  const entry = `hq: { path: 'hq', prefix: '' },`
  const current = existsSync(file) ? readFileSync(file, 'utf8') : ''
  if (/^\s*['"]?hq['"]?\s*:/m.test(current))
    return false

  let next: string | null = null
  const literal = /export default \{\n/
  if (literal.test(current)) {
    next = current.replace(literal, match => `${match}  ${entry}\n`)
  }
  else if (!current.trim() || /export \{ default \} from ['"].*defaults\/app\/Routes['"]/.test(current)) {
    next = `/**
 * Route Registry
 *
 * The framework's routes, plus \`routes/hq.ts\` at the root: the HQ connect
 * and usage endpoints live at fixed paths (\`/api/cli/connect\`,
 * \`/api/v1/usage\`) that every HQ client calls.
 *
 * @see https://docs.stacksjs.com/routing
 */
import type { RouteRegistry } from '@stacksjs/router'
import defaults from '@stacksjs/defaults/app/Routes.ts'

export type { RouteDefinition, RouteRegistry } from '@stacksjs/router'

export default {
  ...defaults,
  ${entry}
} satisfies RouteRegistry
`
  }
  if (next === null)
    throw new Error(`app/Routes.ts has no \`export default {\` to add the hq routes to. Add \`${entry}\` to its registry.`)
  if (!dryRun) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, next)
  }
  return true
}

function migrationTemplate(dialect: SqlDialect): string {
  const statements = [
    ...connectCodesMigrationSql({ dialect }),
    // One row per app connected by a user: the project a connect creates or reuses.
    'CREATE TABLE IF NOT EXISTS hq_projects ('
    + 'id VARCHAR(36) NOT NULL,'
    + 'owner_id VARCHAR(64) NOT NULL,'
    + 'name VARCHAR(64) NOT NULL,'
    + 'name_key VARCHAR(64) NOT NULL,'
    + 'created_at BIGINT NOT NULL,'
    + 'PRIMARY KEY (id),'
    + 'UNIQUE (owner_id, name_key)'
    + ')',
    ...usageCountersMigrationSql({ dialect }),
  ]
  return `-- The tables an HQ service needs (\`buddy make:hq-service\`).
--
-- hq_connect_codes: pending and approved \`buddy hq:connect\` attempts, from
--   \`connectCodesMigrationSql()\` in \`@stacksjs/hq/service\`. No secret is at
--   rest: \`code_hash\` is the SHA-256 of the code the CLI holds and
--   \`sealed_grant\` is the keys encrypted under a key derived from it.
-- hq_projects: the project each connected app maps to, one per user and name.
-- usage_counters: monthly usage per account and meter, from
--   \`usageCountersMigrationSql()\` in \`@stacksjs/hq/meter\`.
--
-- The keys themselves are rows of \`api_keys\`, which \`buddy migrate\` creates
-- with the other auth tables.
${statements.map(statement => `${statement};`).join('\n')}
`
}

function adapterTemplate(name: string): string {
  const Name = pascal(name)
  return `import type { ConnectCodeStore, ConnectGrant, HqServiceAdapter, MeterReading, ReadPrincipal } from '@stacksjs/hq/service'

/**
 * ${name}'s side of the HQ connect contract (\`@stacksjs/hq/service\`).
 *
 * \`buddy hq:connect ${name}\` asks for a code, a signed-in person approves it
 * on /cli/connect with the confirmation code their terminal shows, and the
 * CLI collects the project's keys. The package owns the codes and the wire
 * format; this file owns what they mean here: which project, which keys, and
 * what a read key may see.
 *
 * Nothing in this file touches the database. It is handed a \`ProjectStore\`,
 * which is what lets the package's contract suite run against the same code
 * the routes use (tests/hq-service.test.ts).
 */

export interface HqProject {
  id: string
  name: string
  /** The account usage is metered against. */
  ownerId: string
}

export interface ProjectStore {
  /** The owner's project of this name, compared case-insensitively. */
  findOwnedByName: (ownerId: string, name: string) => Promise<HqProject | null>
  /** Create it, or answer the one a concurrent connect just created. */
  create: (ownerId: string, name: string) => Promise<HqProject>
  /**
   * Mint a key pair for the project: the ingest key the app's SDK writes with
   * and the read key its server reads usage with. The only time either is
   * readable; what is kept is a hash.
   */
  issueKeys: (project: HqProject) => Promise<{ ingestKey: string, readKey: string }>
  /** The project a presented read key belongs to, or null for anything else, an ingest key included. */
  findByReadKey: (readKey: string) => Promise<HqProject | null>
}

/** The signed-in person approving a connect. */
export interface HqUser {
  id: number | string
}

export interface ${Name}AdapterDeps {
  projects: ProjectStore
  codes: ConnectCodeStore
  /** Public web origin, no trailing slash. */
  origin: () => string
  /** The account's standing on every meter this service sells. */
  usage: (ownerId: string) => Promise<MeterReading[]>
}

export function create${Name}Adapter(deps: ${Name}AdapterDeps): HqServiceAdapter<HqUser> {
  async function provision(user: HqUser, { app }: { app: string }): Promise<ConnectGrant> {
    const ownerId = String(user.id ?? '')
    if (!ownerId)
      throw new TypeError('A connect can only be approved by a signed-in user.')

    const project = await deps.projects.findOwnedByName(ownerId, app) ?? await deps.projects.create(ownerId, app)
    // A reused project gets a fresh pair for this connect: keys are stored
    // hashed, so the ones a first machine was given cannot be handed out
    // again, and each machine's pair can be revoked alone.
    const { ingestKey, readKey } = await deps.projects.issueKeys(project)
    return {
      project: { id: project.id, name: project.name },
      ingestKey,
      readKey,
      dashboardUrl: \`\${deps.origin()}/dashboard?project=\${encodeURIComponent(project.id)}\`,
    }
  }

  async function authenticateReadKey(readKey: string): Promise<ReadPrincipal | null> {
    const project = await deps.projects.findByReadKey(readKey)
    // Usage is the account's, so the owner is the principal.
    return project ? { owner: project.ownerId, project: project.id } : null
  }

  return {
    service: '${name}',
    approveUrl: code => \`\${deps.origin()}/cli/connect?code=\${encodeURIComponent(code)}\`,
    upgradeUrl: () => \`\${deps.origin()}/pricing\`,
    codes: deps.codes,
    provision,
    authenticateReadKey,
    usage: principal => deps.usage(principal.owner),
  }
}

/** A \`ProjectStore\` held in memory, for tests. */
export function createMemoryProjectStore(): ProjectStore {
  const projects = new Map<string, HqProject>()
  const readKeys = new Map<string, HqProject>()
  const key = (ownerId: string, name: string): string => \`\${ownerId}/\${name.toLowerCase()}\`
  return {
    async findOwnedByName(ownerId, name) {
      return projects.get(key(ownerId, name)) ?? null
    },
    async create(ownerId, name) {
      const existing = projects.get(key(ownerId, name))
      if (existing)
        return existing
      const project = { id: crypto.randomUUID(), name, ownerId }
      projects.set(key(ownerId, name), project)
      return project
    },
    async issueKeys(project) {
      const pair = { ingestKey: \`sk_ingest_\${crypto.randomUUID()}\`, readKey: \`sk_read_\${crypto.randomUUID()}\` }
      readKeys.set(pair.readKey, project)
      return pair
    },
    async findByReadKey(readKey) {
      return readKeys.get(readKey) ?? null
    },
  }
}
`
}

function serviceTemplate(name: string): string {
  const Name = pascal(name)
  return `import type { HqProject, ProjectStore } from './adapter'
import { createApiKey, verifyApiKeyValue } from '@stacksjs/auth'
import { authLinkBase } from '@stacksjs/auth/link-url'
import { db, getDatabaseDialect } from '@stacksjs/database'
import { createCounter, sqlCounterStore } from '@stacksjs/hq/meter'
import { createHqService, sqlConnectCodeStore } from '@stacksjs/hq/service'
import { create${Name}Adapter } from './adapter'

/**
 * The HQ service wired to this app: projects in \`hq_projects\`, their keys as
 * Stacks API keys, codes in \`hq_connect_codes\` and usage in \`usage_counters\`
 * (all created by the \`*-create-hq-service-tables.sql\` migration).
 * routes/hq.ts mounts it.
 */

/** The meters this service sells, and each one's monthly allowance; \`null\` is unlimited. */
export const METERS: Record<string, number | null> = {
  requests: 10_000,
}

/** What an ingest key may do. Protect write routes with \`.middleware('api:${name}.ingest')\`. */
export const INGEST_SCOPE = '${name}.ingest'
/** What a read key may do: read usage, and any read route you protect with \`.middleware('api:${name}.read')\`. */
export const READ_SCOPE = '${name}.read'
/** The \`owner_type\` of the keys a connect mints. */
export const PROJECT_KEY_OWNER = 'HqProject'

const dialect = getDatabaseDialect() as 'sqlite' | 'mysql' | 'postgres'

/** Count usage with \`counter.record(project.ownerId, 'requests')\`, or decide with \`counter.admit(...)\`. */
export const counter = createCounter({ store: sqlCounterStore(db, { dialect }) })

type Row = Record<string, unknown>

function toProject(row: Row | undefined): HqProject | null {
  return row ? { id: String(row.id), name: String(row.name), ownerId: String(row.owner_id) } : null
}

export const sqlProjectStore: ProjectStore = {
  async findOwnedByName(ownerId, name) {
    return toProject(await (db as any).selectFrom('hq_projects')
      .where('owner_id', '=', ownerId)
      .where('name_key', '=', name.toLowerCase())
      .selectAll()
      .executeTakeFirst())
  },
  async create(ownerId, name) {
    try {
      const project = { id: crypto.randomUUID(), name, ownerId }
      await (db as any).insertInto('hq_projects').values({
        id: project.id,
        owner_id: ownerId,
        name,
        name_key: name.toLowerCase(),
        created_at: Date.now(),
      }).execute()
      return project
    }
    catch (error) {
      // Two approvals racing for one name: the unique (owner_id, name_key)
      // lets one insert win, and the other reuses its project.
      const existing = await sqlProjectStore.findOwnedByName(ownerId, name)
      if (existing)
        return existing
      throw error
    }
  },
  async issueKeys(project) {
    const owner = { type: PROJECT_KEY_OWNER, id: project.id }
    const ingest = await createApiKey({ owner, name: \`hq:connect \${project.name} (ingest)\`, scopes: [INGEST_SCOPE] })
    const read = await createApiKey({ owner, name: \`hq:connect \${project.name} (read)\`, scopes: [READ_SCOPE] })
    return { ingestKey: ingest.plaintext, readKey: read.plaintext }
  },
  async findByReadKey(readKey) {
    const verified = await verifyApiKeyValue(readKey, { scopes: [READ_SCOPE] })
    if (!verified.ok || verified.key.ownerType !== PROJECT_KEY_OWNER)
      return null
    return toProject(await (db as any).selectFrom('hq_projects').where('id', '=', verified.key.ownerId).selectAll().executeTakeFirst())
  },
}

export const ${name}Adapter = create${Name}Adapter({
  projects: sqlProjectStore,
  codes: sqlConnectCodeStore(db, { dialect }),
  // \`config.app.url\` as a URL: a bare host gains https://, no trailing slash.
  origin: authLinkBase,
  async usage(ownerId) {
    return Promise.all(Object.entries(METERS).map(async ([meter, limit]) => ({
      meter,
      used: await counter.read(ownerId, meter),
      limit,
    })))
  },
})

export const hq = createHqService(${name}Adapter)
`
}

function startConnectActionTemplate(): string {
  return `import { Action } from '@stacksjs/actions/runtime'
import { hq } from '../../Hq/service'

export default new Action({
  name: 'StartConnectAction',
  description: 'Issue a CLI connect code and confirmation code',
  method: 'POST',
  apiResponse: false,

  async handle(request) {
    return hq.startConnect(request as never)
  },
})
`
}

function pollConnectActionTemplate(): string {
  return `import { Action } from '@stacksjs/actions/runtime'
import { hq } from '../../Hq/service'

export default new Action({
  name: 'PollConnectAction',
  description: 'Poll an HQ CLI connect code for pending or approved grant',
  method: 'GET',
  apiResponse: false,

  async handle(request) {
    return hq.pollConnect(request as never)
  },
})
`
}

function usageActionTemplate(): string {
  return `import { Action } from '@stacksjs/actions/runtime'
import { hq } from '../../Hq/service'

export default new Action({
  name: 'UsageAction',
  description: 'Report plan meter usage for a read-key principal',
  method: 'GET',
  apiResponse: false,

  async handle(request) {
    return hq.usage(request as never)
  },
})
`
}

function describeConnectActionTemplate(): string {
  return `import { Action } from '@stacksjs/actions/runtime'
import { hq } from '../../Hq/service'

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

export default new Action({
  name: 'DescribeConnectAction',
  description: 'Describe a pending HQ connect code for the approve page',
  method: 'GET',
  apiResponse: false,

  async handle(request) {
    const described = await hq.describeConnect(String(request.getParam?.('code') ?? request.params?.code ?? ''))
    return described ? json({ app: described.app }) : json({ error: 'This connection request is no longer valid.' }, 404)
  },
})
`
}

function approveConnectActionTemplate(): string {
  return `import { Action } from '@stacksjs/actions/runtime'
import { authenticatedUser } from '@stacksjs/auth/middleware'
import { hq } from '../../Hq/service'

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

export default new Action({
  name: 'ApproveConnectAction',
  description: 'Approve a pending HQ connect request after confirming the terminal code',
  method: 'POST',
  apiResponse: false,

  async handle(request) {
    const user = await authenticatedUser(request)
    if (!user?.id)
      return json({ error: 'Sign in to approve this connection.' }, 401)

    const code = String(request.getParam?.('code') ?? request.params?.code ?? '')
    const result = await hq.approveConnect(code, { id: user.id }, (request.jsonBody as { confirm?: unknown } | undefined)?.confirm)
    if (result.ok)
      return json({ ok: true, project: result.project })
    if (result.reason === 'confirmation_mismatch')
      return json({ error: 'That code does not match. Enter the confirmation code your terminal is showing.', reason: result.reason }, 422)
    if (result.reason === 'too_many_attempts')
      return json({ error: 'Too many failed confirmation attempts. Run the command again.', reason: result.reason }, 429)
    if (result.reason === 'already_approved')
      return json({ error: 'This connection was already approved.', reason: result.reason }, 409)
    return json({ error: 'This connection request has expired. Run the command again.', reason: result.reason }, 410)
  },
})
`
}

function routesTemplate(name: string): string {
  return `/**
 * ${name}: the HQ connect and usage endpoints (\`@stacksjs/hq/service\`).
 *
 * \`buddy hq:connect ${name}\` drives the connect endpoints; an app's server
 * reads usage with its read key. Registered at the root in app/Routes.ts,
 * because every HQ client calls these exact paths.
 */

import { route } from '@stacksjs/router'

route.post('/api/cli/connect', 'Actions/Hq/StartConnectAction').rateLimit(10, 'minute').skipCsrf()
route.get('/api/cli/connect/{code}', 'Actions/Hq/PollConnectAction').rateLimit(120, 'minute')
route.get('/api/v1/usage', 'Actions/Hq/UsageAction').rateLimit(60, 'minute')
route.get('/api/cli/connect/{code}/describe', 'Actions/Hq/DescribeConnectAction').middleware('auth').rateLimit(30, 'minute')
route.post('/api/cli/connect/{code}/approve', 'Actions/Hq/ApproveConnectAction').middleware('auth').rateLimit(10, 'minute')
`
}

function connectViewTemplate(name: string): string {
  return `<script client>
import { withCsrfHeader } from '@stacksjs/browser/composables/csrf'
import { withConnectReturn } from '@stacksjs/hq/connect-return'

/**
 * The approve page for \`buddy hq:connect ${name}\` (routes/hq.ts). The CLI
 * opens it with the code it was issued; a signed-in person types the
 * confirmation code their terminal shows, and the CLI collects the project's
 * keys on its next poll. Loading the page creates nothing: only the button
 * does.
 *
 * The confirmation code is deliberately not shown here. A page that displayed
 * it could be agreed with by somebody who was sent the link and has no
 * terminal at all.
 */
const code = new URLSearchParams(useRoute().query).get('code') || ''
const status = state('loading') // loading | signed-out | invalid | ready | connected
const appName = state('')
const connected = state('')
const confirm = state('')
const error = state('')
const busy = state(false)

// Signing in comes straight back here, where the confirmation code is asked
// for. A sign-in that ended on the dashboard would read as the connect having
// worked, and the terminal would be left waiting.
const signInHref = withConnectReturn('/login', code)
const registerHref = withConnectReturn('/register', code)

async function describe(): Promise<void> {
  if (!code) {
    status.set('invalid')
    return
  }
  try {
    const res = await fetch(\`/api/cli/connect/\${encodeURIComponent(code)}/describe\`, { credentials: 'same-origin' })
    if (res.status === 401) {
      status.set('signed-out')
      return
    }
    const data = await res.json().catch(() => ({}))
    if (!res.ok || !data.app) {
      status.set('invalid')
      return
    }
    appName.set(String(data.app))
    status.set('ready')
  }
  catch {
    status.set('invalid')
  }
}

// Somebody who signs in elsewhere (another tab, a password manager's window)
// comes back to a page still asking them to sign in, and nothing on it says a
// refresh would move it on. Coming back to the tab asks again. The tab becoming
// visible, not the window gaining focus: focus also fires on the mouse-down of
// a click that arrives from another app.
useEventListener('visibilitychange', (event: Event) => {
  if ((event.target as Document | null)?.visibilityState === 'visible' && status() === 'signed-out')
    describe()
})

async function approve(event: Event): Promise<void> {
  event.preventDefault()
  if (busy())
    return
  const typed = confirm().trim()
  if (!typed) {
    error.set('Enter the confirmation code your terminal is showing.')
    return
  }
  busy.set(true)
  error.set('')
  try {
    const res = await fetch(\`/api/cli/connect/\${encodeURIComponent(code)}/approve\`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: withCsrfHeader({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ confirm: typed }),
    })
    const data = await res.json().catch(() => ({}))
    if (res.status === 401) {
      status.set('signed-out')
      return
    }
    if (!res.ok) {
      error.set(data.error || 'Could not approve the connection.')
      return
    }
    connected.set(data.project?.name || appName())
    status.set('connected')
  }
  catch {
    error.set('Something went wrong. Please try again.')
  }
  finally {
    busy.set(false)
  }
}

describe()
</script>

<template>
  <main class="flex items-center justify-center px-6 py-12 min-h-[100dvh]">
    <div class="max-w-md w-full">
      <p :if="status() === 'loading'" class="text-center text-gray-500 text-sm">Checking the connection request…</p>

      <div :if="status() === 'signed-out'" class="text-center">
        <h1 class="font-semibold text-xl tracking-tight">Sign in to connect your app</h1>
        <p class="mt-2 text-gray-600 text-sm">Your terminal is waiting for you to approve this connection. Sign in and you will come straight back here to enter the confirmation code it is showing.</p>
        <div class="flex flex-col gap-3 mt-6">
          <a :href="signInHref" class="block py-2.5 w-full font-semibold text-center text-sm text-white bg-gray-900 rounded-lg">Sign in</a>
          <a :href="registerHref" class="block py-2.5 w-full text-center text-sm border rounded-lg">Create an account</a>
        </div>
      </div>

      <div :if="status() === 'invalid'" class="text-center">
        <h1 class="font-semibold text-xl tracking-tight">This link is no longer valid</h1>
        <p class="mt-2 text-gray-600 text-sm">A connection request lasts ten minutes and can be approved once. Run the connect command again to get a new one.</p>
      </div>

      <div :if="status() === 'connected'" class="text-center" role="status">
        <h1 class="font-semibold text-xl tracking-tight">Connected</h1>
        <p class="mt-2 text-gray-600 text-sm">{{ connected() }} is connected to ${name}. You can close this tab and return to your terminal.</p>
      </div>

      <div :if="status() === 'ready'">
        <div class="mb-6 text-center">
          <h1 class="font-semibold text-xl tracking-tight">Connect {{ appName() }} to ${name}?</h1>
          <p class="mt-2 text-gray-600 text-sm">This creates a project called {{ appName() }} in your account, or reuses the one you already have, and sends its keys to the terminal that asked.</p>
        </div>
        <div :if="error()" role="alert" class="mb-4 px-3 py-2 text-red-700 text-sm bg-red-50 rounded-lg">{{ error() }}</div>
        <form @submit="approve">
          <label for="connect-confirm" class="block mb-1.5 font-medium text-gray-600 text-xs">Confirmation code from your terminal</label>
          <input id="connect-confirm" name="confirm" type="text" required autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="12" placeholder="ABC-DEF" :model="confirm" class="mb-4 px-3.5 py-2.5 w-full font-mono text-center text-sm tracking-[0.2em] uppercase border rounded-lg" aria-describedby="connect-confirm-help">
          <button type="submit" :disabled="busy()" class="py-2.5 w-full font-semibold text-sm text-white bg-gray-900 rounded-lg">{{ busy() ? 'Connecting…' : 'Approve connection' }}</button>
        </form>
        <p id="connect-confirm-help" class="mt-4 text-center text-gray-500 text-xs">The command you ran printed this code. If you did not just run a connect command yourself, or you were sent this link, close this page.</p>
      </div>
    </div>
  </main>
</template>
`
}

function testTemplate(name: string): string {
  const Name = pascal(name)
  return `import { createMemoryConnectCodeStore } from '@stacksjs/hq/service'
import { hqServiceContract } from '@stacksjs/hq/testing'
import { create${Name}Adapter, createMemoryProjectStore } from '../app/Hq/adapter'

// The HQ connect contract, against this service's adapter with in-memory
// stores: code issue, hashing at rest, approval with the confirmation code,
// single-use keys, expiry, project reuse, read-key refusal and the usage shape.
hqServiceContract('${name}', () => ({
  adapter: create${Name}Adapter({
    projects: createMemoryProjectStore(),
    codes: createMemoryConnectCodeStore(),
    origin: () => 'https://${name}.test',
    usage: async () => [{ meter: 'requests', used: 0, limit: 10_000 }],
  }),
  user: { id: 1 },
}))
`
}

/**
 * ORM-generated routes
 *
 * Auto-generates CRUD REST API routes based on model `useApi` trait definitions.
 *
 * User-defined routes in `./routes/` are loaded first and take priority: every
 * generated route is registered only if no user route already answers that
 * method and path SHAPE, so a hand-written `/api/sites/{siteId}` claims the
 * endpoint a generated `/api/sites/{id}` would otherwise take. Each skip is
 * logged, naming the route that won.
 *
 * That contract holds for the generator in this file. It does NOT hold for a
 * vendored `storage/framework/orm/routes.ts` old enough to compare paths
 * literally, which sees two different strings and registers alongside the
 * hand-written route (stacksjs/stacks#2364). Nothing re-vendors that file, so
 * every loader resolves this package first and falls back to the vendored copy
 * only when the package is unreachable.
 */

import process from 'node:process'
import type { DbWriteResult } from '@stacksjs/database/runtime'
import { db, dialectCapabilities, ensureQueryBuilderBootstrapped, mutationCount, sqlDateTime } from '@stacksjs/database/runtime'
import type { EnhancedRequest, MiddlewareReference } from '@stacksjs/router'
import { parseBearerToken, route } from '@stacksjs/router'
import { projectPath, storagePath } from '@stacksjs/path'
import type { QueryBuilderOptions } from '@stacksjs/query-builder'
import { config as queryBuilderConfig, setConfig } from '@stacksjs/query-builder'
import { HttpError } from '@stacksjs/error-handling'
import { log } from '@stacksjs/logging/runtime'
import { API_ABILITIES, apiBasePath, applyCasts, applySorting, belongsToEntries, buildIndexPaginator, buildReadColumnMap, dashboardRoleMiddleware, describeContradictoryRoleGates, describeUnrestrictedAuthWrites, describeUnscopedMutatingModels, describeUnscopedReadModels, dropHiddenInputs, filterFillable, getWritableFields, hasRoleOrAuthorizationMiddleware, hiddenFieldsForModel, indexRouteShapes, mapWriteError, modelUsesSoftDeletes, ownershipDeclaredUnscoped, policyDecision, resolveAbilityMiddleware, resolveIndexPageArgs, resolveRowScopingPolicy, routeShapeKey, shouldSkipUnscopedReadRoute, stampOwnership, stripHidden, toSnakeCase, toSnakeCaseKeys, validateWriteBody } from './auto-crud'
import type { PolicyGate, RegisteredRouteLike } from './auto-crud'
import type { RegisteredModelDefinition } from './model-registry'
import { loadModelRegistryWithOrigins, resolveModelApiSelection, selectApiModels } from './model-registry'
import { sensitiveAttributes } from './sensitive-attributes'
import { resolveOptimisticLockingConfig } from './optimistic-lock'
import type { OwnershipUser } from './ownership'
import { effectiveOwnershipConfig } from './ownership'
import { connectionConflictWarning, splitProjectQueryBuilderConfig } from './project-query-builder-config'
import { ModelEventCancelledError, ObserverCancelledError } from './observers'
import type { ModelLifecycle } from './define-model'
import { InvalidTransitionError } from './state-machine'
import { resolveTenancyConfig, Tenancy } from './tenancy'
import { auditsModelReads, recordModelRead } from './traits/audit'
import { collectEncryptedAttributes, decryptRowForRead, encryptRowForWrite } from './utils/encrypted'

/**
 * The query handle, as these auto-generated routes have to use it.
 *
 * `db.selectFrom` is typed `<T extends TableName>(table: T)`, which resolves a
 * row shape from the table NAME. These routes are generated per model at
 * runtime: the table and the columns arrive as strings out of a request, so
 * there is no literal for those overloads to resolve, and every chained call
 * came back mistyped. The file papered over that with sixteen `(db)`
 * casts, which unchecked the whole handle at every one of them.
 *
 * One cast, at the boundary where a runtime string meets a type that wants a
 * literal, against an interface naming exactly the chain this file builds.
 * Everything downstream of it is checked again.
 */
interface DynamicQuery {
  where: {
    (_column: string, _operator: string, _value: unknown): DynamicQuery
    (_criteria: Record<string, unknown>): DynamicQuery
    /** Grouped conditions, built inside the callback. */
    (_group: (_qb: DynamicQuery) => DynamicQuery): DynamicQuery
  }
  orWhere: {
    (_column: string, _operator: string, _value: unknown): DynamicQuery
    /** A fragment with bound values, rendered at its position. */
    (_fragment: { sql: string, parameters: readonly unknown[] }): DynamicQuery
  }
  whereIn: (_column: string, _values: readonly unknown[]) => DynamicQuery
  whereNull: (_column: string) => DynamicQuery
  whereNotNull: (_column: string) => DynamicQuery
  select: (_columns: string | string[]) => DynamicQuery
  selectAll: () => DynamicQuery
  orderBy: (_column: string, _direction?: 'asc' | 'desc') => DynamicQuery
  limit: (_n: number) => DynamicQuery
  offset: (_n: number) => DynamicQuery
  values: (_data: Record<string, unknown>) => DynamicQuery
  set: (_data: Record<string, unknown>) => DynamicQuery
  get: () => Promise<Record<string, unknown>[]>
  execute: () => Promise<DbWriteResult & Record<string, unknown>[]>
  executeTakeFirst: () => Promise<Record<string, unknown> | undefined>
  count: () => Promise<number | Record<string, unknown>>
}

interface DynamicDb {
  selectFrom: (_table: string) => DynamicQuery
  insertInto: (_table: string) => DynamicQuery
  updateTable: (_table: string) => DynamicQuery
  deleteFrom: (_table: string) => DynamicQuery
}



// Apply the project's optional `config/qb.ts` (stacksjs/stacks#1930), but
// not its connection.
//
// The file is NOT scaffolded - it's a per-project escape hatch, absent on a
// fresh clone or clean container build, where a hard `await import(...)`
// used to abort the whole ORM-route bootstrap. So a missing file is normal.
//
// The connection is already configured when this runs: `./auto-crud` imports
// `@stacksjs/database/runtime`, which resolves it from config/database.ts and
// hands it to the query builder. This file used to set it again - from qb.ts
// whole, or from `DB_*` when there was no qb.ts - and the last writer won,
// so a scaffold leftover `database: 'database/stacks.sqlite'` in qb.ts sent
// every model query there. See ./project-query-builder-config.
// Ensure `@stacksjs/query-builder` holds the env/config connection defaults
// before inspecting `queryBuilderConfig` or checking `config/qb.ts` conflicts.
ensureQueryBuilderBootstrapped()
const qbConfigPath = projectPath('config/qb.ts')
let projectQbConfig: QueryBuilderOptions | undefined

try {
  projectQbConfig = (await import(qbConfigPath)).default
}
catch {
  log.debug('[orm] No config/qb.ts override found - using the connection from config/database.ts')
}

if (projectQbConfig) {
  const { behaviour, conflicts } = splitProjectQueryBuilderConfig(projectQbConfig, queryBuilderConfig)
  if (conflicts.length)
    log.warn(connectionConflictWarning(conflicts))
  setConfig(behaviour as Parameters<typeof setConfig>[0])
}

// Load defaults first, recursively, then let app/Models override by model name.
// `models` is every model, because `?include=` resolves relations through it
// whether or not the related model publishes an API of its own; which models
// get routes is `apiModels`, below.
const registry = await loadModelRegistryWithOrigins({
  defaultsRoot: storagePath('framework/defaults/app/Models'),
  userRoot: projectPath('app/Models'),
  onImportError: (file, error) => log.warn(`[orm] Could not load model ${file}: ${(error as Error).message}`),
})
const models = registry.models

/**
 * Acquire the configured connection only when a handler queries it. Route
 * registration is also used by OpenAPI/codegen and needs no live database.
 * @see {@link DynamicQuery} for why this cast is the honest one.
 */
function dynamicDb(): DynamicDb {
  return db as unknown as DynamicDb
}

function shouldExposeErrorDetail(): boolean {
  if (process.env.APP_DEBUG === 'true')
    return true

  return process.env.APP_ENV !== 'production' && process.env.NODE_ENV !== 'production'
}

function serverErrorResponse(message: string, err: unknown): Response {
  log.error(`[orm] ${message}`, err)
  const body: Record<string, unknown> = { error: message }
  if (shouldExposeErrorDetail())
    body.detail = String(err)
  return jsonResponse(body, 500)
}

function encryptedKeysForModel(model: RegisteredModelDefinition): string[] {
  const attrs = collectEncryptedAttributes(model)
  if (!attrs.length)
    return []

  const keys = new Set<string>()

  for (const attr of attrs) {
    keys.add(attr)
    keys.add(toSnakeCase(attr))
  }

  return [...keys]
}

/**
 * The value a write here stamps into `created_at`, `updated_at` or
 * `deleted_at`.
 *
 * MySQL takes `sqlDateTime()`, the framework's canonical form: strict mode
 * rejects the trailing `Z` of `toISOString()` with "Incorrect datetime value",
 * so store, update, destroy and bulk-delete all answered 500 on a MySQL-wire
 * connection. The other dialects keep `toISOString()`. On SQLite that string
 * is what these routes read back and return, and the zoneless canonical form
 * would change every response to a value `new Date()` reads as local time.
 * Moving them is a wider decision than this fix.
 *
 * Asked of the query builder's live config, the connection `dynamicDb()`
 * writes through, rather than `DB_CONNECTION`: config/database.ts can name a
 * different default.
 */
function writeTimestamp(): string {
  return dialectCapabilities(queryBuilderConfig.dialect).wire === 'mysql' ? sqlDateTime() : new Date().toISOString()
}

/** A loaded model, with the lifecycle `defineModel()` gave it. */
interface LifecycleModel { __lifecycle?: ModelLifecycle }

/**
 * Issue a delete between the model's delete hooks. The route keeps its own
 * statement, which carries the tenant and owner filters; the model supplies
 * everything a delete sets off.
 */
async function deleteThroughModel(
  model: LifecycleModel,
  conn: DynamicDb,
  rows: Array<Record<string, unknown>>,
  mark: boolean,
  write: (conn: DynamicDb, now: string) => Promise<unknown>,
): Promise<void> {
  const now = writeTimestamp()
  const lifecycle = model.__lifecycle

  if (!lifecycle) {
    await write(conn, now)
    return
  }

  await lifecycle.remove(lifecycle.hydrate(rows), { mark, at: now }, () => write(conn, now))
}

/**
 * Insert `values` between the model's create hooks, which see them in plain
 * text. The route keeps its own statement; a model that was not built by
 * `defineModel()` has no hooks, and its row is encrypted here instead.
 */
async function createThroughModel(
  model: LifecycleModel,
  values: Record<string, unknown>,
  encrypt: (values: Record<string, unknown>) => Promise<Record<string, unknown>>,
  write: (columns: Record<string, unknown>) => Promise<Record<string, unknown>>,
): Promise<{ stored: Record<string, unknown>, touched: boolean }> {
  if (!model.__lifecycle)
    return { stored: await write(await encrypt(values)), touched: false }
  return model.__lifecycle.create(values, write)
}

/** Update `stored` between the model's update hooks (see {@link createThroughModel}). */
async function updateThroughModel(
  model: LifecycleModel,
  stored: Record<string, unknown>,
  changes: Record<string, unknown>,
  encrypt: (values: Record<string, unknown>) => Promise<Record<string, unknown>>,
  write: (columns: Record<string, unknown>) => Promise<Record<string, unknown> | null>,
): Promise<boolean> {
  if (!model.__lifecycle)
    return await write(await encrypt(changes)) !== null

  return model.__lifecycle.update(stored, changes, write)
}

/** A write that an observer or a before-event listener refused. */
function isCancelledWrite(err: unknown): boolean {
  return err instanceof ObserverCancelledError || err instanceof ModelEventCancelledError
}

const routeShapeIndex = indexRouteShapes<RegisteredRouteLike>(route.routes)

// Helper: claim a route shape unless an earlier registration already owns it.
/**
 * Is an earlier route already serving this method and path shape?
 *
 * Compared by shape, not by literal path, because a hand-written
 * `/api/sites/{siteId}` and a generated `/api/sites/{id}` address the same URLs
 * and differ only in the parameter's name. A literal comparison sees two
 * different strings, registers the generated route anyway, and whichever won
 * registration serves: the hand-written handler's authorization check simply
 * stops running (stacksjs/stacks#2364).
 *
 * The first claim is added to the index before registration. That keeps later
 * generated routes consistent with the router's first-registration-wins rule
 * without rescanning and renormalizing the full route array for every model.
 *
 * A skip is logged. Silence previously meant both "skipped correctly" and
 * "compared literally and skipped nothing", and those are indistinguishable
 * from outside the process. Naming the route that won also surfaces the
 * parameter-name mismatch that makes this confusing in the first place.
 */
function routeClaimed(method: string, path: string): boolean {
  const key = routeShapeKey(method, path)
  const existing = routeShapeIndex.get(key)

  if (!existing) {
    routeShapeIndex.set(key, { method, path })
    return false
  }

  const existingPath = String((existing).path ?? '')
  log.debug(
    `[orm] Skipping generated ${method} ${path} - already defined`
    + `${existingPath && existingPath !== path ? ` as ${existingPath}` : ''}.`,
  )
  return true
}

// Helper: get hidden attribute names from a model (including framework-managed auth secrets)
function getHiddenFields(model: RegisteredModelDefinition): string[] {
  return hiddenFieldsForModel(model)
}

async function selectedSensitiveFields(url: URL, req: EnhancedRequest, allowed: ReadonlySet<string>): Promise<Set<string>> {
  const fields = url.searchParams.get('fields')
  if (!fields || !allowed.size)
    return new Set()

  const requested = fields.split(',')
    .map(field => field.trim())
    .filter(field => /^[a-z_][a-z0-9_]*$/i.test(field))
    .map(toSnakeCase)
    .filter(field => allowed.has(field))
  return requested.length && await authedUserFromRequest(req) ? new Set(requested) : new Set()
}

// Naive English pluralization for hasMany relation names. Matches
// bun-query-builder's table-name convention (User → users, CarPhoto →
// car_photos). Edge cases (mouse → mice, child → children) are not
// covered — models that need them should override `useApi.uri`.
function pluralize(s: string): string {
  if (s.endsWith('y') && !/[aeiou]y$/i.test(s)) return `${s.slice(0, -1)}ies`
  if (/(?:s|x|z|ch|sh)$/i.test(s)) return `${s}es`

  return `${s}s`
}

/**
 * Eager-load `belongsTo` + `hasMany` relations declared on a model and
 * attach them under snake_case keys on each row. Hidden fields are
 * recursively stripped from every loaded relation so a `?include=user`
 * on a Booking can never leak the user's password hash even if a future
 * model marks it fillable.
 *
 * Limited to one level of depth — `?include=user.host_profile` would
 * need a recursive walker that's beyond the scope of the v1 implementation.
 */
function addAuditedRows(audits: Map<string, unknown[]>, modelName: string, ids: unknown[]): void {
  if (ids.length === 0) return

  const existing = audits.get(modelName)
  if (existing) existing.push(...ids)
  else audits.set(modelName, ids)
}

async function writeReadAudits(audits: Map<string, unknown[]>, operation: 'index' | 'show', req: EnhancedRequest): Promise<void> {
  if (audits.size === 0) return
  // Explicitly public generated routes can still be called with a valid bearer token.
  await authedUserFromRequest(req)
  for (const [name, ids] of audits)
    await recordModelRead(name, operation, ids)
}

async function applyIncludes(
  rows: Array<Record<string, unknown>>,
  model: RegisteredModelDefinition,
  includeParam: string,
  modelsRegistry: Record<string, RegisteredModelDefinition>,
  req: EnhancedRequest,
  audits: Map<string, unknown[]>,
): Promise<Array<Record<string, unknown>>> {
  if (!rows.length) return rows

  const requested = includeParam.split(',').map(s => s.trim()).filter(Boolean)
  if (!requested.length) return rows

  const belongsTo = belongsToEntries(model.belongsTo)
  const hasMany: string[] = Array.isArray(model.hasMany) ? model.hasMany.filter((m): m is string => typeof m === 'string') : []
  const hasOne: string[] = Array.isArray(model.hasOne) ? model.hasOne.filter((m): m is string => typeof m === 'string') : []

  // Build a lookup: snake_case include key → { kind, modelName }
  const allowed = new Map<string, { kind: 'belongsTo' | 'hasOne' | 'hasMany', modelName: string, foreignKey?: string }>()
  for (const relation of belongsTo) allowed.set(toSnakeCase(relation.model), { kind: 'belongsTo', modelName: relation.model, foreignKey: relation.foreignKey })
  for (const m of hasOne) allowed.set(toSnakeCase(m), { kind: 'hasOne', modelName: m })
  for (const m of hasMany) allowed.set(pluralize(toSnakeCase(m)), { kind: 'hasMany', modelName: m })

  let cachedAuthedUser: OwnershipUser | null | undefined
  const getAuthedUser = async () => {
    if (cachedAuthedUser === undefined)
      cachedAuthedUser = await authedUserFromRequest(req)
    return cachedAuthedUser
  }

  for (const include of requested) {
    const meta = allowed.get(include)
    if (!meta) continue // silently drop unknown includes — same shape as filter handling

    const related = modelsRegistry[meta.modelName]
    if (!related) continue

    // Enforce related model policy + ownership so ?include= cannot bypass
    // authorization or leak cross-tenant rows.
    const refused = await policyRefusal(meta.modelName, 'viewAny', req)

    if (refused) {
      for (const r of rows) r[include] = meta.kind === 'hasMany' ? [] : null
      continue
    }

    const relRowScoped = effectiveOwnershipConfig(related) !== null
    const relOwn = relRowScoped
      ? await resolveOwnership(related, await getAuthedUser(), req)
      : { enforced: false, value: null as unknown, field: '', bypass: false }

    if (relOwn.enforced && !relOwn.bypass && (relOwn.value == null || (Array.isArray(relOwn.value) && relOwn.value.length === 0))) {
      for (const r of rows) r[include] = meta.kind === 'hasMany' ? [] : null
      continue
    }

    const relatedTable = related.table || pluralize(toSnakeCase(meta.modelName))
    const relatedHidden = getHiddenFields(related)
    const relatedEncrypted = encryptedKeysForModel(related)
    const auditRelated = auditsModelReads(related)
    const relatedKey = toSnakeCase(related.primaryKey ?? 'id')
    const relatedAttrs = async (row: Record<string, unknown>): Promise<Record<string, unknown>> => {
      if (auditRelated) addAuditedRows(audits, meta.modelName, [row[relatedKey]])
      const decrypted = relatedEncrypted.length ? await decryptRowForRead(row, relatedEncrypted, { model: meta.modelName, table: relatedTable }) : row
      return stripHidden(applyReadCasts(decrypted, related), relatedHidden)
    }

    if (meta.kind === 'belongsTo') {
      const fkOnParent = meta.foreignKey ?? `${toSnakeCase(meta.modelName)}_id`
      const ids = [...new Set(rows.map(r => r[fkOnParent]).filter(v => v != null))]

      if (!ids.length) {
        for (const r of rows) r[include] = null
        continue
      }

      let relQuery = dynamicDb().selectFrom(relatedTable).whereIn('id', ids)
      if (modelUsesSoftDeletes(related))
        relQuery = relQuery.whereNull('deleted_at')

      if (relOwn.enforced && !relOwn.bypass && relOwn.value != null) {
        relQuery = Array.isArray(relOwn.value)
          ? relQuery.where(relOwn.field, 'in', relOwn.value)
          : relQuery.where(relOwn.field, '=', relOwn.value)
      }

      const childRows = await relQuery.get()
      const byId = new Map<string, Record<string, unknown>>()
      for (const cr of childRows ?? []) byId.set(String(cr.id), await relatedAttrs(cr))
      for (const r of rows) r[include] = byId.get(String(r[fkOnParent])) ?? null
    }
    else if (meta.kind === 'hasOne') {
      // hasOne: child row carries parent_id pointing back at the parent.
      const parentName = String(model.name ?? '')
      const fkOnChild = meta.foreignKey ?? `${toSnakeCase(parentName)}_id`
      const parentIds = [...new Set(rows.map(r => r.id).filter(v => v != null))]

      if (!parentIds.length) {
        for (const r of rows) r[include] = null
        continue
      }

      let relQuery = dynamicDb().selectFrom(relatedTable).whereIn(fkOnChild, parentIds)
      if (modelUsesSoftDeletes(related))
        relQuery = relQuery.whereNull('deleted_at')

      if (relOwn.enforced && !relOwn.bypass && relOwn.value != null) {
        relQuery = Array.isArray(relOwn.value)
          ? relQuery.where(relOwn.field, 'in', relOwn.value)
          : relQuery.where(relOwn.field, '=', relOwn.value)
      }

      const childRows = await relQuery.get()
      const byParent = new Map<string, Record<string, unknown>>()

      for (const cr of childRows ?? []) {
        const key = String(cr[fkOnChild])
        if (!byParent.has(key))
          byParent.set(key, await relatedAttrs(cr))
      }

      for (const r of rows) r[include] = byParent.get(String(r.id)) ?? null
    }
    else {
      // hasMany: child rows have parent_id pointing back at us.
      const parentName = String(model.name ?? '')
      const fkOnChild = meta.foreignKey ?? `${toSnakeCase(parentName)}_id`
      const parentIds = [...new Set(rows.map(r => r.id).filter(v => v != null))]

      if (!parentIds.length) {
        for (const r of rows) r[include] = []
        continue
      }

      let relQuery = dynamicDb().selectFrom(relatedTable).whereIn(fkOnChild, parentIds)
      if (modelUsesSoftDeletes(related))
        relQuery = relQuery.whereNull('deleted_at')

      if (relOwn.enforced && !relOwn.bypass && relOwn.value != null) {
        relQuery = Array.isArray(relOwn.value)
          ? relQuery.where(relOwn.field, 'in', relOwn.value)
          : relQuery.where(relOwn.field, '=', relOwn.value)
      }

      const childRows = await relQuery.get()
      const grouped = new Map<string, Array<Record<string, unknown>>>()

      for (const cr of childRows ?? []) {
        const key = String(cr[fkOnChild])
        const arr = grouped.get(key) ?? []
        arr.push(await relatedAttrs(cr))
        grouped.set(key, arr)
      }

      for (const r of rows) r[include] = grouped.get(String(r.id)) ?? []
    }
  }

  return rows
}

// Apply user-defined `set:` hooks (e.g. User.set.password = bcrypt) before
// raw DB writes so the auto-CRUD store/update endpoints don't end up storing
// plaintext where the model declared a transformation. Errors MUST propagate:
// swallowing a failing password-hash setter would silently persist plaintext.
async function applyDefinedSetters(data: Record<string, unknown>, model: RegisteredModelDefinition): Promise<Record<string, unknown>> {
  const setters = model?.set
  if (!setters || typeof setters !== 'object') return data

  const out: Record<string, unknown> = { ...data }

  for (const [key, fn] of Object.entries(setters)) {
    if (typeof fn !== 'function') continue

    const snakeKey = toSnakeCase(key)
    const targetKey = key in out ? key : (snakeKey in out ? snakeKey : null)
    if (!targetKey) continue

    out[targetKey] = await fn(out)
  }

  return out
}

// Apply set-side casts (input → DB shape) so PATCH /api/cars/{id} with
// `{ instant_book: true }` writes `1`, matching what model.create() does.
// applyCasts handles BOTH key spellings (attribute name + snake column).
function applySetCasts(data: Record<string, unknown>, model: RegisteredModelDefinition): Record<string, unknown> {
  return applyCasts(data, model?.casts as Parameters<typeof applyCasts>[1], 'set')
}

// Apply read-side casts (DB shape → JS-typed values) so the auto-CRUD
// returns `instant_book: true` instead of the raw SQLite text `"1"`.
// DB rows come back keyed by snake_case columns while casts are declared
// by attribute name — applyCasts matches either spelling.
function applyReadCasts<T extends Record<string, unknown> | null | undefined>(row: T, model: RegisteredModelDefinition): T {
  return applyCasts(row, model?.casts as Parameters<typeof applyCasts>[1], 'get')
}

// Helper: create JSON response
function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

// Same as jsonResponse but stamps `request_id` into the body for error
// envelopes. Pairs with the X-Request-ID response header so SPAs + RUM
// tooling can correlate a user-facing error to a specific log line
// without relying on header capture.
function errorResponse(req: (EnhancedRequest & { _requestId?: unknown }) | null | undefined, body: Record<string, unknown>, status = 400): Response {
  const reqId = req?._requestId
  const enriched = reqId ? { ...body, request_id: reqId } : body
  return new Response(JSON.stringify(enriched), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const MAX_BODY_BYTES = 1_048_576

async function getRequestBody(req: EnhancedRequest): Promise<Record<string, unknown>> {
  // Body-size check runs FIRST so even pre-parsed bodies (jsonBody attached
  // by upstream middleware) can't slip past the cap. We trust the
  // advertised content-length header here — clients that lie about it
  // get caught when the actual text is read below.
  const contentLength = Number(req.headers?.get?.('content-length') ?? 0)
  if (contentLength > MAX_BODY_BYTES)
    throw new HttpError(413, `Request body exceeds ${MAX_BODY_BYTES}-byte limit`)

  if (req.jsonBody && typeof req.jsonBody === 'object') {
    return req.jsonBody as Record<string, unknown>
  }

  if (req.formBody && typeof req.formBody === 'object') {
    return req.formBody as Record<string, unknown>
  }

  try {
    const text = await req.clone().text()
    if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES)
      throw new HttpError(413, `Request body exceeds ${MAX_BODY_BYTES}-byte limit`)
    if (!text) return {}

    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  }
  catch (err) {
    if (err instanceof HttpError) throw err

    throw new HttpError(400, `Invalid JSON body: ${(err as Error).message}`)
  }
}

// Helper: coerce a primary-key-shaped value submitted by a client (bulk-delete IDs,
// path params, etc.) into a number when the column looks numeric, or pass through
// when it's a non-empty string (UUID, slug). Anything else becomes null and the
// caller should reject with 422.
function coerceId(raw: unknown): number | string | null {
  if (raw == null) return null
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : null

  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return null

    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed)
      return Number.isFinite(n) && n > 0 ? n : null
    }

    return trimmed
  }

  return null
}

// Helper: extract bearer token from a request, falling back to the raw header
// when the enhanced request hasn't attached a `bearerToken()` method.
function bearerOf(req: EnhancedRequest): string | null {
  const fn = req.bearerToken

  if (typeof fn === 'function') {
    const t = fn.call(req)
    if (t) return t
  }

  return parseBearerToken(req.headers?.get?.('authorization') ?? null)
}

// Helper: resolve the authed user via the @stacksjs/auth façade — used by the
// `authedFill` model option to derive ownership-stamping fields like
// `host_profile_id` from the requesting user. Returns null when unauthed.
async function authedUserFromRequest(req: EnhancedRequest): Promise<OwnershipUser | null> {
  const stored = req._authenticatedUser
  if (stored) return stored

  const token = bearerOf(req)
  if (!token) return null

  try {
    const { Auth } = await import('@stacksjs/auth')
    const user = await (Auth).getUserFromToken(token)
    if (user) req._authenticatedUser = user
    return user || null
  }
  catch {
    return null
  }
}

/**
 * A model's policy, consulted for one ability, as a 403 or nothing
 * (stacksjs/stacks#2883).
 *
 * `policy.ts` has declared Nova's vocabulary all along and nothing consulted
 * it, because nothing could: resolution keyed on `args[0].constructor.name` and
 * these handlers hold rows the query builder returned, whose constructor is
 * `Object`. `Gate.inspectFor` resolves by model name instead.
 *
 * Three states, and each one matters here:
 *
 *   - no policy registered for this model: returns null, and NOTHING about the
 *     request changes. That is the state all 107 framework models and every
 *     existing app are in, so this is what keeps wiring policies in from being
 *     a breaking change.
 *   - allowed: null as well.
 *   - denied: a 403 carrying the policy's own message.
 *
 * `hasPolicy` is checked before the user is resolved, because resolving the
 * user costs a token lookup and a query. An unpoliced model pays one Map
 * lookup for all of this.
 *
 * Failure is split deliberately. If `@stacksjs/auth` cannot be imported at all
 * then no policy can have been registered either - the registry lives in that
 * module - so there is nothing to enforce and the request proceeds, matching
 * what `authedUserFromRequest` already does with the same failure. A policy
 * that THROWS is the opposite case: a model that HAS a policy, whose answer we
 * failed to get, so that fails closed.
 */
let authGateModule: typeof import('@stacksjs/auth') | undefined

/** The Gate, or null when `@stacksjs/auth` cannot be loaded. See `policyDecision`. */
async function authGate(): Promise<PolicyGate | null> {
  try {
    const { Gate } = authGateModule ??= await import('@stacksjs/auth')
    return Gate
  }
  catch {
    return null
  }
}

/**
 * Whether this model has a policy at all, without resolving anyone.
 *
 * For the one caller that would have to do WORK to produce a subject:
 * bulk-delete needs a row per id, and fetching one per id for the 107 models
 * that have no policy would be a query per id that did not exist before.
 */
async function hasPolicyFor(modelName: string): Promise<boolean> {
  const gate = await authGate()
  return !!gate && gate.hasPolicy(modelName)
}

/** A model's policy, consulted for one ability, as a 403 response or nothing. */
async function policyRefusal(
  modelName: string,
  ability: 'viewAny' | 'view' | 'create' | 'update' | 'delete',
  req: EnhancedRequest,
  subject?: unknown,
): Promise<Response | null> {
  const refusal = await policyDecision(
    modelName,
    ability,
    { gate: authGate, user: () => authedUserFromRequest(req) },
    subject,
  )

  return refusal ? jsonResponse({ error: refusal.message }, refusal.status) : null
}

// Helper: resolve the authed user's "owner identity" for a given model so
// the auto-CRUD update/destroy/bulk-destroy paths can compare it against
// the row's `field`.
//
// `ownership` model config shape:
//   ownership: {
//     field: 'host_profile_id',           // column on this row
//     resolve: async (user) => number?,   // what value of `field` does
//                                         // the authed user own?
//     bypass?: (user) => boolean,         // optional admin escape hatch
//   }
//
// Returns the resolved owner value, or `null` if the model has no
// ownership config (caller should treat as "no per-row check").
// Helper: do row's ownership field value belong to the resolved owner?
// Supports both scalar (single owner id) and array (set of allowed ids,
// useful for two-hop ownership where a Photo's car_id must be ∈ the
// authed host's owned car ids).
function ownsRow(rowField: unknown, ownerValue: unknown): boolean {
  if (rowField == null || ownerValue == null) return false
  if (Array.isArray(ownerValue))
    return ownerValue.some(v => String(v) === String(rowField))

  return String(rowField) === String(ownerValue)
}

// Does this model carry a direct `team_id` column? Declared attributes are
// keyed by attribute name (camelCase `teamId`) but the DB column is
// snake_case `team_id` — accept either spelling, always return the column.
// Adapt a raw EnhancedRequest to the `{ bearerToken, cookies }` shape
// @stacksjs/auth's team resolver expects. The handler can't rely on
// `req.bearerToken()` being wired here (the auto-CRUD paths read the
// Authorization header directly via bearerOf), so surface the credential
// from the header and parse the Cookie header for the session/token cookie.
async function resolveOwnership(
  model: RegisteredModelDefinition,
  user: OwnershipUser | null | undefined,
  req: EnhancedRequest,
): Promise<{ enforced: boolean, value: unknown, field: string, bypass: boolean }> {
  const cfg = effectiveOwnershipConfig(model)
  if (!cfg || !cfg.field || typeof cfg.resolve !== 'function')
    return { enforced: false, value: null, field: '', bypass: false }
  const bypass = typeof cfg.bypass === 'function' ? !!cfg.bypass(user, req) : false
  let value: unknown = null
  try {
    value = await cfg.resolve(user, req)
  }
  catch { value = null }
  return { enforced: true, value, field: String(cfg.field), bypass }
}

async function verifyBelongsToOwnership(
  model: RegisteredModelDefinition,
  data: Record<string, unknown>,
  allModels: Record<string, RegisteredModelDefinition>,
  user: OwnershipUser | null | undefined,
  req: EnhancedRequest,
): Promise<Response | null> {
  const relations = belongsToEntries(model.belongsTo)
  if (relations.length === 0)
    return null

  for (const rel of relations) {
    const parent = allModels[rel.model]
    if (!parent || !effectiveOwnershipConfig(parent))
      continue

    const fkSnake = toSnakeCase(rel.foreignKey)
    const matchingKeys = Object.keys(data).filter(k => toSnakeCase(k) === fkSnake)
    if (matchingKeys.length === 0)
      continue

    const fkVal = data[matchingKeys[0]!]
    for (let i = 1; i < matchingKeys.length; i++) {
      if (String(data[matchingKeys[i]!]) !== String(fkVal)) {
        return jsonResponse({ error: `Conflicting values provided for ${fkSnake}` }, 422)
      }
    }
    if (fkVal === null || fkVal === undefined || fkVal === '')
      continue

    const parentOwn = await resolveOwnership(parent, user, req)
    if (!parentOwn.enforced || parentOwn.bypass)
      continue
    if (!user)
      return jsonResponse({ error: 'Auth required' }, 401)
    if (parentOwn.value == null || (Array.isArray(parentOwn.value) && parentOwn.value.length === 0))
      return jsonResponse({ error: `${rel.model} not found` }, 404)

    const parentTable = parent.table || `${toSnakeCase(rel.model)}s`
    const parentPk = toSnakeCase(parent.primaryKey ?? 'id')
    const parentRow = await dynamicDb()
      .selectFrom(parentTable)
      .where(parentPk, '=', fkVal)
      .executeTakeFirst() as Record<string, unknown> | undefined

    if (!parentRow || !ownsRow(parentRow[parentOwn.field], parentOwn.value)) {
      return jsonResponse({ error: `${rel.model} not found` }, 404)
    }
  }

  return null
}

// Helper: apply a model's `authedFill` config for the given lifecycle hook.
// Returns a partial object to merge into the insert/update payload.
async function resolveAuthedFill(
  model: RegisteredModelDefinition,
  hook: 'creating' | 'updating',
  user: OwnershipUser | null | undefined,
  req: EnhancedRequest,
): Promise<Record<string, unknown>> {
  const cfg = model?.authedFill?.[hook]
  if (!cfg) return {}

  if (typeof cfg === 'function') {
    try {
      const result = await cfg(user, req)
      return result && typeof result === 'object' ? result as Record<string, unknown> : {}
    }
    catch {
      return {}
    }
  }

  if (typeof cfg === 'object') {
    const out: Record<string, unknown> = {}

    for (const [field, getter] of Object.entries(cfg)) {
      try {
        out[field] = typeof getter === 'function' ? await (getter as (u: OwnershipUser | null | undefined, r: EnhancedRequest) => unknown)(user, req) : getter
      }
      catch { /* ignore individual getter errors */ }
    }

    return out
  }

  return {}
}

/**
 * The `api` section of `config/security.ts`: row scoping and model selection.
 *
 * Read by path rather than through `@stacksjs/config`, matching how this file
 * already reads `config/qb.ts`: route registration runs inside the ORM's own
 * import graph, and the config package is the one import orm defers to a
 * microtask precisely to keep that graph acyclic. A missing or malformed file
 * resolves to the defaults, so an app without the settings behaves exactly as
 * it did. stacksjs/stacks#2375, stacksjs/stacks#2866.
 */
const securityApiConfig: { rowScoping?: unknown, models?: unknown } | undefined = await (async () => {
  try {
    return (await import(projectPath('config/security.ts'))).default?.api
  }
  catch {
    return undefined
  }
})()

// `process.env`, not the typed `env` proxy: these are override knobs for
// framework defaults, not variables an app declares in `config/env.ts`, and
// putting them there would make every app's env schema carry settings it did
// not choose.
const rowScopingPolicy = resolveRowScopingPolicy(securityApiConfig?.rowScoping, process.env.STACKS_API_ROW_SCOPING)

/**
 * The `useApi` models this app publishes: `security.api.models`, overridden by
 * `STACKS_MODEL_APIS`. Unset is the app's own models. stacksjs/stacks#2866,
 * stacksjs/stacks#2954.
 */
const apiModels = (() => {
  const selection = resolveModelApiSelection(securityApiConfig?.models, process.env.STACKS_MODEL_APIS)
  const { models: selected, unmatched } = selectApiModels(registry, selection)

  if (unmatched.length > 0) {
    const setting = selection.source === 'env' ? 'STACKS_MODEL_APIS' : 'security.api.models'
    log.warn(`[orm] ${setting} names ${unmatched.length === 1 ? 'a model' : 'models'} with no \`useApi\` trait, so no API was generated for ${unmatched.join(', ')}.`)
  }

  return selected
})()

/** Models registering mutating routes that no row-level check applies to. */
const unscopedMutatingModels: string[] = []

/** Models whose auth-gated read routes (`index`/`show`) have no row-level scoping or role gate. */
const unscopedReadModels: string[] = []

/**
 * Models whose `dashboard.roles` gates the sidebar row while their own
 * `useApi.middleware` declares a side public. Reported together at the end.
 */
const contradictoryRoleGates: Array<{ model: string, abilities: string[] }> = []

/**
 * Models registering mutating routes guarded only by `auth` with no row-level
 * ownership and no role/permission middleware. Reported once at boot.
 */
const unrestrictedAuthWriteModels: Array<{ model: string, abilities: string[] }> = []

// Register CRUD routes for each selected model with a useApi trait
for (const [modelName, model] of Object.entries(apiModels)) {
  const useApi = model.traits?.useApi
  if (!useApi) continue

  // useApi can be `true` (auto-derive uri from table) or an object with { uri, routes }
  const apiConfig = typeof useApi === 'object' ? useApi : {}
  const uri = apiConfig.uri || model.table || modelName.toLowerCase() + 's'

  const enabledRoutes: string[] = apiConfig.routes || ['index', 'show', 'store', 'update', 'destroy']
  const table = model.table || uri
  const fillableFields = getWritableFields(model)
  const hiddenFields = getHiddenFields(model)
  const sensitiveNames = sensitiveAttributes(model)
  const sensitiveColumns = new Set(sensitiveNames.flatMap(name => [name, toSnakeCase(name)]))
  const encryptRow = async (values: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const keys = encryptedKeysForModel(model)
    return keys.length ? encryptRowForWrite(values, keys, sensitiveColumns) : values
  }
  const writableHiddenFields = hiddenFields.filter(name => !sensitiveColumns.has(name) || model.attributes?.[name]?.guarded)
  const configuredSensitive = new Set<string>((apiConfig.sensitiveFields ?? []).map(toSnakeCase)
    .filter((name: string) => sensitiveColumns.has(name)))
  const basePath = apiBasePath(uri, apiConfig.prefix)

  // Read-path column allowlist: declared model attributes + system columns +
  // `belongsTo` foreign keys, minus anything marked `hidden`, mapped from EITHER spelling (attribute
  // name or snake_case column) to the real snake_case column. Computed once
  // per model and shared by `?sort=` and the `?<column>=` filter loop so
  // neither can target a ghost column (camelCase attribute → 500) nor
  // enumerate sensitive/hidden columns.
  const readColumns = buildReadColumnMap(model.attributes, hiddenFields, model.belongsTo)

  // Per-model middleware from the `useApi.middleware` field. Secure-by-default
  // on both sides: with nothing declared, reads AND writes get `auth`. A public
  // catalog asks for it with `middleware: { read: [], write: ['auth'] }`, or
  // opens everything with `middleware: []`. See `resolveApiMiddleware`.
  //
  // `model.dashboard` is read for its `roles`, which gate these routes as well
  // as the sidebar row they sit behind. Until #2883 the list reached only the
  // sidebar, so a model declaring `roles: ['admin']` hid its row and served
  // every endpoint to anyone signed in.
  //
  // `abilities` is the per-route granularity; `read`/`write` are the coarse
  // sides the boot warnings below are phrased in.
  const { abilities, declared } = resolveAbilityMiddleware(useApi, model.dashboard)

  // A role list beside an ability its own middleware emptied is contradictory,
  // and the explicit middleware wins. Collected per model, reported once at the
  // end. Checked per ability rather than per side: `{ destroy: [] }` opens one
  // route, and only the routes this model actually registers can be open.
  if (dashboardRoleMiddleware(model.dashboard)) {
    const open = API_ABILITIES.filter(ability => enabledRoutes.includes(ability) && abilities[ability].length === 0)
    if (open.length > 0)
      contradictoryRoleGates.push({ model: modelName, abilities: open })
  }

  const hasMutating = ['store', 'update', 'destroy'].some(r => enabledRoutes.includes(r))

  // Named per ability, for the same reason the contradiction report is: once
  // one ability can override its side, "the write side is empty" is both too
  // loose and too strict. `{ write: [], store: ['auth'] }` leaves nothing
  // unauthenticated the warning should name, and `{ store: [] }` opens a route
  // the old side check could not see at all.
  const openWrites = API_ABILITIES.filter(ability =>
    ability !== 'index' && ability !== 'show' && enabledRoutes.includes(ability) && abilities[ability].length === 0,
  )
  if (declared && openWrites.length > 0)
    log.warn(`[orm] ${modelName}: registering UNAUTHENTICATED ${openWrites.join(', ')} at ${basePath} (explicit empty \`middleware\` opt-out)`)

  // Anonymous reads are recorded, not warned about.
  //
  // They warranted a warning while they were the silent DEFAULT — that was the
  // #2224 hazard. Now that reads default to `auth`, an open read route only
  // exists because a model asked for it in as many words, and asking is
  // legitimate: every public catalog does it. The framework's own 15 catalog
  // models declare it, so warning here meant 15 lines on every boot about
  // behaviour that is working as intended, which is how a warning stops being
  // read at all. `debug` keeps it available to anyone auditing the surface.
  const openReads = API_ABILITIES.filter(ability =>
    (ability === 'index' || ability === 'show') && enabledRoutes.includes(ability) && abilities[ability].length === 0,
  )
  if (declared && openReads.length > 0)
    log.debug(`[orm] ${modelName}: registering public ${openReads.join(', ')} at ${basePath} (declared an empty read \`middleware\`)`)

  // Row-scoped resource? (explicit `ownership`, or a model with a team_id
  // column that's auto-team-scoped). If so its index/show handlers below
  // restrict every row to the caller's team — which requires knowing who is
  // calling, so force `auth` onto the read routes even though catalog tables
  // (no team_id, no ownership) stay anonymously browsable. Computed once and
  // reused by the handlers to gate the (DB-hitting) ownership resolution.
  const rowScoped = !!effectiveOwnershipConfig(model)
  const forceAuth = (names: string[]): string[] => (rowScoped && !names.includes('auth')) ? ['auth', ...names] : names
  const indexMiddleware = forceAuth(abilities.index)
  const showMiddleware = forceAuth(abilities.show)

  // A model with no ownership config and no team_id column gets mutating
  // routes that no row-level check applies to: authentication says who is
  // calling, and nothing says which rows are theirs. That is right for a
  // public catalog table and wrong nearly everywhere else, and declaring
  // nothing is what a model does by accident as well as on purpose — so the
  // set is reported at boot, and `security.api.rowScoping: 'deny'` refuses to
  // register the routes at all. stacksjs/stacks#2375.
  const declaredUnscoped = ownershipDeclaredUnscoped(model)
  const writesAreUnscoped = hasMutating && !rowScoped && !declaredUnscoped
  if (writesAreUnscoped)
    unscopedMutatingModels.push(modelName)

  // A model that said `ownership: false` is unscoped on purpose. Recorded, not
  // warned about, for the same reason the public-read line is: a warning about
  // behaviour somebody asked for in as many words is a warning people stop
  // reading.
  if (hasMutating && declaredUnscoped)
    log.debug(`[orm] ${modelName}: registering unscoped mutating routes at ${basePath} (declared \`ownership: false\`)`)

  const skipMutatingRoutes = writesAreUnscoped && rowScopingPolicy === 'deny'
  const skipIndexRoute = shouldSkipUnscopedReadRoute({
    rowScoped,
    declaredUnscoped,
    rowScopingPolicy,
    middleware: indexMiddleware,
  })
  const skipShowRoute = shouldSkipUnscopedReadRoute({
    rowScoped,
    declaredUnscoped,
    rowScopingPolicy,
    middleware: showMiddleware,
  })
  const hasUnscopedAuthReads = !rowScoped && !declaredUnscoped && (
    (enabledRoutes.includes('index') && indexMiddleware.length > 0 && !hasRoleOrAuthorizationMiddleware(indexMiddleware))
    || (enabledRoutes.includes('show') && showMiddleware.length > 0 && !hasRoleOrAuthorizationMiddleware(showMiddleware))
  )
  if (hasUnscopedAuthReads)
    unscopedReadModels.push(modelName)

  if (hasMutating && !rowScoped && !skipMutatingRoutes) {
    const authOnlyWrites = (['store', 'update', 'destroy'] as const).filter(ability =>
      enabledRoutes.includes(ability)
      && abilities[ability].includes('auth')
      && !hasRoleOrAuthorizationMiddleware(abilities[ability]),
    )
    if (authOnlyWrites.length > 0)
      unrestrictedAuthWriteModels.push({ model: modelName, abilities: authOnlyWrites })
  }

  // Local helper: chain `.middleware()` for every entry in `names`.
  // The chainable return value from `route.get/post/...` accepts one
  // name per call, so we fold the list into successive calls.
  //
  // `names` is required rather than defaulted: every call site names the
  // ability it is registering, so narrowing one route cannot leave another
  // quietly on the read side's list (stacksjs/stacks#2883).
  const applyMiddleware = <T extends { middleware?(name: MiddlewareReference): T }>(chain: T, names: string[]): T => {
    let r = chain

    for (const name of names) {
      if (r && typeof r.middleware === 'function') r = r.middleware(name as MiddlewareReference)
    }

    return r
  }

  // GET /api/{uri} — list all records (paginated, sortable)
  if (!skipIndexRoute && enabledRoutes.includes('index') && !routeClaimed('GET', basePath)) {
    applyMiddleware(route.get(basePath, async (req: EnhancedRequest) => {
      try {
        const url = new URL(req.url)
        // Clamped, NaN-safe page/perPage (page >= 1, perPage in [1, 100],
        // default perPage 15 to match Model.paginate() / resolvePageArgs).
        const { page, perPage, offset } = resolveIndexPageArgs(url.searchParams)
        const sort = url.searchParams.get('sort')

        // Before any query work: a listing nobody may see should not be built.
        const refusedList = await policyRefusal(modelName, 'viewAny', req)
        if (refusedList) return refusedList

        let query = dynamicDb().selectFrom(table)
        query = applySorting(query, sort, readColumns)

        // Apply query string filters: ?status=active&name=foo filters by column values.
        // Reserved query params (pagination, sort, etc.) are skipped. Filter keys are
        // resolved through the readColumns allowlist (either spelling of a declared,
        // non-hidden attribute → snake_case column) — an unknown key is ignored rather
        // than emitted as raw SQL (e.g. `WHERE limit = ?` would blow up because `limit`
        // is a SQL keyword), and hidden columns can't be equality-probed.
        const RESERVED = new Set(['page', 'per_page', 'sort', 'fields', 'search', 'include', 'limit', 'offset', 'with_count', 'withTrashed', 'onlyTrashed'])
        const activeFilters: Array<[string, string]> = []

        for (const [key, value] of url.searchParams.entries()) {
          if (RESERVED.has(key) || !value) continue
          if (!/^[a-z_][a-z0-9_]*$/i.test(key)) continue

          const col = readColumns.get(key)

          if (col) {
            activeFilters.push([col, value])
            query = query.where(col, '=', value)
          }
        }

        // Apply search across non-hidden, non-encrypted fillable fields: ?search=keyword.
        // Hidden/encrypted columns are excluded to prevent blind substring exfiltration,
        // and LIKE wildcards in the query term are escaped so `%` / `_` match literally.
        const searchTerm = url.searchParams.get('search')
        const hiddenSet = new Set(hiddenFields.flatMap(f => [f, toSnakeCase(f)]))
        const searchableFields = fillableFields
          .filter((field) => {
            const snake = toSnakeCase(field)
            if (hiddenSet.has(field) || hiddenSet.has(snake)) return false

            const attr = model.attributes?.[field]
            if (attr?.encrypted === true) return false

            return true
          })
          .slice(0, 5)
        // `!` escapes the wildcards: a backslash in `ESCAPE '\'` is an
        // unterminated literal on MySQL, which also reads "col" as a string.
        const escapedSearch = searchTerm ? searchTerm.replace(/[!%_]/g, ch => `!${ch}`) : ''
        const likePattern = `%${escapedSearch}%`
        const searchColumn = dialectCapabilities(queryBuilderConfig.dialect).wire === 'mysql'
          ? (col: string) => `\`${col}\``
          : (col: string) => `"${col}"`
        // A bound fragment through orWhere(): the db builder's orWhereRaw()
        // takes no bindings and threw, so every ?search= answered 500.
        const searchClause = (qb: DynamicQuery, col: string): DynamicQuery =>
          qb.orWhere({ sql: `${searchColumn(col)} LIKE ? ESCAPE '!'`, parameters: [likePattern] })

        if (searchTerm && searchableFields.length > 0) {
          query = query.where((qb: DynamicQuery) => {
            for (const field of searchableFields) {
              qb = searchClause(qb, toSnakeCase(field))
            }

            return qb
          })
        }

        // Apply field selection: ?fields=id,name,email restricted to declared model
        // attributes, relation foreign keys, and standard system columns so callers
        // cannot probe arbitrary undeclared columns via 200 vs 500 responses.
        const allowedSelectableFields = new Set<string>(['id', 'uuid', 'created_at', 'updated_at', 'deleted_at'])
        for (const attrName of Object.keys(model.attributes || {}))
          allowedSelectableFields.add(toSnakeCase(attrName))

        for (const rel of belongsToEntries(model.belongsTo)) {
          if (rel.foreignKey) allowedSelectableFields.add(toSnakeCase(rel.foreignKey))
        }

        const tenancyCfgIndex = resolveTenancyConfig(model.traits as Record<string, unknown> | undefined)
        if (tenancyCfgIndex) allowedSelectableFields.add(tenancyCfgIndex.column)
        const optLockCfgIndex = resolveOptimisticLockingConfig(model.traits as Record<string, unknown> | undefined)
        if (optLockCfgIndex) allowedSelectableFields.add(optLockCfgIndex.column)

        const auditReads = auditsModelReads(model)
        const auditKey = toSnakeCase(model.primaryKey ?? 'id')
        const fieldsParam = url.searchParams.get('fields')
        const exposedSensitive = await selectedSensitiveFields(url, req, configuredSensitive)
        const responseHiddenFields = hiddenFields.filter(name => !exposedSensitive.has(toSnakeCase(name)))
        const hiddenSensitive = sensitiveNames.filter(name => !exposedSensitive.has(toSnakeCase(name)))
        let auditOnlyColumn = false

        if (fieldsParam) {
          const selectedFields = fieldsParam.split(',')
            .map(f => f.trim())
            .filter(f => /^[a-z_][a-z0-9_]*$/i.test(f))
            .map(f => toSnakeCase(f))
            .filter(f => allowedSelectableFields.has(f) && (!sensitiveColumns.has(f) || exposedSensitive.has(f)))

          if (selectedFields.length > 0) {
            auditOnlyColumn = auditReads && !selectedFields.includes(auditKey)
            query = query.select(auditOnlyColumn ? [...selectedFields, auditKey] : selectedFields)
          }
        }

        // Row-level ownership scoping (resolved before trashed-query authorization
        // so only authorized admin/bypass callers can inspect soft-deleted records).
        const authedForIndex = (rowScoped || url.searchParams.get('withTrashed') === 'true' || url.searchParams.get('onlyTrashed') === 'true')
          ? await authedUserFromRequest(req)
          : null
        const own = rowScoped
          ? await resolveOwnership(model, authedForIndex, req)
          : { enforced: false, value: null as unknown, field: '', bypass: false }

        // Soft-delete filtering. Honors both `useSoftDeletes` and `softDeletable`.
        // ?withTrashed=true / ?onlyTrashed=true are strictly gated behind admin
        // bypass or explicit `allowTrashedQueries: true` + authenticated caller.
        const usesSoftDeletes = modelUsesSoftDeletes(model)
        const allowTrashed = Boolean(own.bypass || ((apiConfig as { allowTrashedQueries?: boolean }).allowTrashedQueries && authedForIndex))
        const withTrashed = allowTrashed && url.searchParams.get('withTrashed') === 'true'
        const onlyTrashed = allowTrashed && url.searchParams.get('onlyTrashed') === 'true'

        if (usesSoftDeletes && !withTrashed) {
          query = onlyTrashed ? query.whereNotNull('deleted_at') : query.whereNull('deleted_at')
        }

        // Active multi-tenancy scoping (belongsToTenant)
        const activeTenantIdIndex = tenancyCfgIndex && !Tenancy.isSuspended() ? Tenancy.current() : null

        if (tenancyCfgIndex && !Tenancy.isSuspended()) {
          if (activeTenantIdIndex !== null) {
            query = query.where(tenancyCfgIndex.column, '=', activeTenantIdIndex)
          }
          else if (tenancyCfgIndex.required) {
            return jsonResponse({ error: 'Tenant context required' }, 403)
          }
        }

        if (own.enforced && !own.bypass) {
          if (own.value == null || (Array.isArray(own.value) && own.value.length === 0)) {
            // Authed but owns nothing (e.g. no active team membership) — an
            // empty page, never another tenant's rows. `private, no-store`
            // so a shared cache can't hand this to a different caller.
            const emptyPaginator = buildIndexPaginator(url, page, perPage, 0, false, undefined)
            return new Response(JSON.stringify({
              data: [],
              ...emptyPaginator,
            }), { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store', Vary: 'Authorization' } })
          }

          query = Array.isArray(own.value)
            ? query.where(own.field, 'in', own.value)
            : query.where(own.field, '=', own.value)
        }

        // Simple-paginate probe: fetch one extra row so `has_more_pages`
        // is known without a COUNT. Slice the probe row off BEFORE casts /
        // includes so applyIncludes doesn't fire N+1 relation queries for a
        // row that's about to be discarded.
        const rawResults = (await query.limit(perPage + 1).offset(offset).get()) || []
        const hasMore = rawResults.length > perPage
        const pageRows = hasMore ? rawResults.slice(0, perPage) : rawResults
        const audits = new Map<string, unknown[]>()
        if (auditReads) addAuditedRows(audits, modelName, pageRows.map(row => row[auditKey]))
        const modelEncryptedKeys = encryptedKeysForModel(model)
        let records = await Promise.all(pageRows.map(async (r) => {
          // Keep the audit-only column out of the casts, includes, and payload.
          const visible = stripHidden(r, hiddenSensitive)
          const projected = auditOnlyColumn ? { ...visible } : visible
          if (auditOnlyColumn) delete projected[auditKey]
          const decrypted = modelEncryptedKeys.length ? await decryptRowForRead(projected, modelEncryptedKeys, { model: modelName, table }) : projected
          return stripHidden(applyReadCasts(decrypted, model), responseHiddenFields)
        }))

        const includeParam = url.searchParams.get('include')
        if (includeParam)
          records = await applyIncludes(records, model, includeParam, models, req, audits)

        // Total count is opt-in via ?with_count=true. Skipping it by default
        // turns the index from "two queries every request" into "one", which
        // is a meaningful win on big tables — the SPA usually paginates by
        // "load more" anyway and doesn't need a precise total.
        const wantCount = url.searchParams.get('with_count') === 'true'
        let total: number | undefined

        if (wantCount) {
          try {
            // bun-query-builder's count() resolves to a number directly —
            // not to a builder you call executeTakeFirst() on. The previous
            // shape silently swallowed a TypeError in this try/catch and
            // total stayed `undefined`, defeating the whole opt-in.
            //
            // Scope the count to the caller's rows too — an unscoped COUNT
            // would leak the cross-tenant total even though the page data is
            // team-filtered.
            let countQuery = dynamicDb().selectFrom(table)
            for (const [col, value] of activeFilters)
              countQuery = countQuery.where(col, '=', value)

            if (searchTerm && searchableFields.length > 0) {
              countQuery = countQuery.where((qb: DynamicQuery) => {
                for (const field of searchableFields) {
                  qb = searchClause(qb, toSnakeCase(field))
                }

                return qb
              })
            }

            if (usesSoftDeletes && !withTrashed) {
              countQuery = onlyTrashed ? countQuery.whereNotNull('deleted_at') : countQuery.whereNull('deleted_at')
            }

            if (tenancyCfgIndex && !Tenancy.isSuspended() && activeTenantIdIndex !== null) {
              countQuery = countQuery.where(tenancyCfgIndex.column, '=', activeTenantIdIndex)
            }

            if (own.enforced && !own.bypass && own.value != null) {
              countQuery = Array.isArray(own.value)
                ? countQuery.where(own.field, 'in', own.value)
                : countQuery.where(own.field, '=', own.value)
            }

            const raw = await countQuery.count()
            const n = typeof raw === 'number' ? raw : Number(raw?.count ?? raw)
            if (Number.isFinite(n)) total = n
          } catch {
            // count() may not be supported by all query builder versions
          }
        }

        const respHeaders: Record<string, string> = { 'Content-Type': 'application/json' }
        if (total !== undefined && !Number.isNaN(total)) respHeaders['X-Total-Count'] = String(total)
        // Shared caching is safe ONLY when the route is genuinely public: no
        // auth/role middleware, no row ownership scoping (even for admins with
        // bypass, who see every tenant's rows!), and no policy. Otherwise keep
        // responses private so CDNs/proxies never leak authed/multi-tenant data.
        const isPublicIndex = configuredSensitive.size === 0 && !auditReads && audits.size === 0 && indexMiddleware.length === 0 && !rowScoped && !(await hasPolicyFor(modelName))
        respHeaders['Cache-Control'] = isPublicIndex
          ? 'public, max-age=15, must-revalidate'
          : 'private, no-store'
        respHeaders.Vary = 'Authorization, Cookie'

        const paginator = buildIndexPaginator(url, page, perPage, records.length, hasMore, total)
        const body = JSON.stringify({
          data: records,
          ...paginator,
        })
        await writeReadAudits(audits, 'index', req)
        return new Response(body, { status: 200, headers: respHeaders })
      }
      catch (err) {
        if (err instanceof HttpError) {
          const body: Record<string, unknown> = { error: err.message }
          if (err.details !== undefined) body.details = err.details
          return jsonResponse(body, err.status || 400)
        }

        return serverErrorResponse(`Failed to fetch ${uri}`, err)
      }
    }), indexMiddleware)
  }

  // GET /api/{uri}/{id} — show single record
  if (!skipShowRoute && enabledRoutes.includes('show') && !routeClaimed('GET', `${basePath}/{id}`)) {
    applyMiddleware(route.get(`${basePath}/{id}`, async (req: EnhancedRequest) => {
      try {
        const id = coerceId(req.params?.id)

        // Validate ID parameter — coerceId returns null for negatives,
        // empty strings, NaN, etc., so this single check catches them all.
        if (id == null) {
          return jsonResponse({ error: 'Invalid ID parameter' }, 400)
        }

        const result = await dynamicDb().selectFrom(table).where({ id }).executeTakeFirst()

        if (!result) {
          return jsonResponse({ error: `${modelName} not found` }, 404)
        }

        // Row-level ownership + multi-tenancy enforcement for show.
        const url = new URL(req.url)
        const authedForShow = (rowScoped || url.searchParams.get('withTrashed') === 'true')
          ? await authedUserFromRequest(req)
          : null
        const own = rowScoped
          ? await resolveOwnership(model, authedForShow, req)
          : { enforced: false, value: null as unknown, field: '', bypass: false }

        const showUsesSoftDeletes = modelUsesSoftDeletes(model)
        const showAllowTrashed = Boolean(own.bypass || ((apiConfig as { allowTrashedQueries?: boolean }).allowTrashedQueries && authedForShow))
        const showWithTrashed = showAllowTrashed && url.searchParams.get('withTrashed') === 'true'
        if (showUsesSoftDeletes && (result).deleted_at && !showWithTrashed) {
          return jsonResponse({ error: `${modelName} not found` }, 404)
        }

        const showTenancyCfg = resolveTenancyConfig(model.traits as Record<string, unknown> | undefined)

        if (showTenancyCfg && !Tenancy.isSuspended()) {
          const activeTenant = Tenancy.current()
          if (activeTenant !== null && String((result as Record<string, unknown>)[showTenancyCfg.column]) !== String(activeTenant)) {
            return jsonResponse({ error: `${modelName} not found` }, 404)
          }

          if (activeTenant === null && showTenancyCfg.required) {
            return jsonResponse({ error: 'Tenant context required' }, 403)
          }
        }

        if (own.enforced && !own.bypass) {
          if (own.value == null || !ownsRow((result as Record<string, unknown>)[own.field], own.value)) {
            return jsonResponse({ error: `${modelName} not found` }, 404)
          }
        }

        // After the 404 and the ownership check, so a policy is asked only
        // about a row this caller could otherwise have seen.
        const refusedView = await policyRefusal(modelName, 'view', req, result)
        if (refusedView) return refusedView

        const audits = new Map<string, unknown[]>()

        if (auditsModelReads(model)) {
          const auditKey = toSnakeCase(model.primaryKey ?? 'id')
          addAuditedRows(audits, modelName, [(result as Record<string, unknown>)[auditKey]])
        }

        const modelEncryptedKeys = encryptedKeysForModel(model)
        const exposedSensitive = await selectedSensitiveFields(url, req, configuredSensitive)
        const responseHiddenFields = hiddenFields.filter(name => !exposedSensitive.has(toSnakeCase(name)))
        const visible = stripHidden(result, sensitiveNames.filter(name => !exposedSensitive.has(toSnakeCase(name))))
        const decryptedResult = modelEncryptedKeys.length ? await decryptRowForRead(visible, modelEncryptedKeys, { model: modelName, table }) : visible
        let payload: Record<string, unknown> = stripHidden(applyReadCasts(decryptedResult, model), responseHiddenFields)

        // ?include=user,host_profile,car_photos hydrates declared relations.
        // Hidden fields are recursively stripped from each loaded relation.
        const includeParam = url.searchParams.get('include')

        if (includeParam) {
          const [withRel] = await applyIncludes([payload], model, includeParam, models, req, audits)
          if (withRel) payload = withRel
        }

        const isPublicShow = configuredSensitive.size === 0 && audits.size === 0 && showMiddleware.length === 0 && !rowScoped && !(await hasPolicyFor(modelName))
        const cacheControl = isPublicShow
          ? 'public, max-age=30, must-revalidate'
          : 'private, no-store'

        // ETag incorporates updated_at plus query variant (`include`, `withTrashed`)
        // so changing includes never hits a stale 304, and 304 responses always
        // carry Cache-Control and Vary headers.
        const lastWrite = (payload)?.updated_at || (payload)?.created_at
        const variantSuffix = `${includeParam ? `:inc=${includeParam}` : ''}${showWithTrashed ? ':trashed' : ''}`
        const etag = lastWrite && isPublicShow
          ? `W/"${(payload).id}-${String(lastWrite)}${variantSuffix}"`
          : undefined
        const ifNoneMatch = req.headers?.get?.('if-none-match')

        if (etag && ifNoneMatch && ifNoneMatch === etag) {
          return new Response(null, {
            status: 304,
            headers: {
              ETag: etag,
              'Cache-Control': cacheControl,
              Vary: 'Authorization, Cookie',
            },
          })
        }

        const headers: Record<string, string> = { 'Content-Type': 'application/json' }
        if (etag) headers.ETag = etag
        headers['Cache-Control'] = cacheControl
        headers.Vary = 'Authorization, Cookie'
        const body = JSON.stringify({ data: payload })
        await writeReadAudits(audits, 'show', req)
        return new Response(body, { status: 200, headers })
      }
      catch (err) {
        if (err instanceof HttpError) {
          const body: Record<string, unknown> = { error: err.message }
          if (err.details !== undefined) body.details = err.details
          return jsonResponse(body, err.status || 400)
        }

        return serverErrorResponse(`Failed to fetch ${modelName}`, err)
      }
    }), showMiddleware)
  }

  // POST /api/{uri} — create record
  if (!skipMutatingRoutes && enabledRoutes.includes('store') && !routeClaimed('POST', basePath)) {
    applyMiddleware(route.post(basePath, async (req: EnhancedRequest) => {
      try {
        const body = await getRequestBody(req)
        // Belt-and-suspenders: drop hidden inputs FIRST so a curious client
        // can't sneak `payment_intent_id` etc. into a POST even if a future
        // change accidentally flips them to fillable.
        const safeBody = dropHiddenInputs(body, writableHiddenFields)
        let data = filterFillable(safeBody, fillableFields)

        // Stamp ownership / context-aware fields from the authed user before
        // the body fillable check, so models can declare e.g.
        //   authedFill: { creating: { host_profile_id: async (u) => ... } }
        // and never have to ship a custom Store action just to attach FKs.
        const authedUser = await authedUserFromRequest(req)

        if (authedUser) {
          const stamped = await resolveAuthedFill(model, 'creating', authedUser, req)

          for (const [k, v] of Object.entries(stamped)) {
            if (v !== undefined && v !== null) {
              const snakeK = toSnakeCase(k)

              for (const existingKey of Object.keys(data)) {
                if (toSnakeCase(existingKey) === snakeK && existingKey !== k)
                  delete data[existingKey]
              }

              data[k] = v
            }
          }
        }

        const storeTenancyCfg = resolveTenancyConfig(model.traits as Record<string, unknown> | undefined)

        if (storeTenancyCfg && !Tenancy.isSuspended()) {
          const activeTenant = Tenancy.current()

          if (activeTenant !== null) {
            for (const existingKey of Object.keys(data)) {
              if (toSnakeCase(existingKey) === storeTenancyCfg.column)
                delete data[existingKey]
            }

            data[storeTenancyCfg.column] = activeTenant
          }
          else if (storeTenancyCfg.required) {
            return jsonResponse({ error: 'Tenant context required' }, 403)
          }
        }

        // No subject, matching the declared `create?(user)` signature: there is
        // no row yet, and passing the payload would be inventing an argument
        // the Policy interface does not document.
        const refusedCreate = await policyRefusal(modelName, 'create', req)
        if (refusedCreate) return refusedCreate

        // Every row-scoped create is stamped from the authenticated ownership
        // resolver. Client input can never assign a record to another team.
        const own = await resolveOwnership(model, authedUser, req)

        if (own.enforced && !own.bypass) {
          if (!authedUser) return jsonResponse({ error: 'Auth required' }, 401)

          const stamped = stampOwnership(data, own.field, own.value)
          if (stamped.error) return jsonResponse({ error: stamped.error }, 403)

          data = stamped.data
        }

        // Verify any submitted belongsTo foreign key targets a parent row owned by the caller.
        const parentRefusal = await verifyBelongsToOwnership(model, data, models, authedUser, req)
        if (parentRefusal) return parentRefusal

        if (Object.keys(data).length === 0) {
          return jsonResponse({ error: 'No fillable fields provided' }, 422)
        }

        // Run declared validation rules. Models declare `validation: { rule:
        // schema.string().required().email() }` per attribute — without this
        // call, those declarations were dead documentation.
        const v = validateWriteBody(data, model, 'creating')
        if (!v.valid) return jsonResponse({ success: false, message: 'Validation failed', errors: v.errors }, 422)

        // A `useUuid` model gets its uuid here, as `Model.create()` gives it one.
        if (model.traits?.useUuid && !data.uuid)
          data.uuid = crypto.randomUUID()

        // Add timestamps if model uses them
        if (model.traits?.useTimestamps !== false) {
          const now = writeTimestamp()
          data.created_at = now
          data.updated_at = now
        }

        // 1) User-defined `set:` hooks first (e.g. User.set.password = bcrypt)
        //    so plaintext inputs never reach the DB on POST /api/users.
        // 2) Then the cast pass so booleans/JSON/dates are coerced to the
        //    column shape (mirror of model.create() write path).
        // 3) LAST, map attribute-name keys to their snake_case column
        //    spellings — migration drivers snake_case attribute names into
        //    columns, so a camelCase fillable like `discountType` would
        //    otherwise target a nonexistent column and 500 the INSERT.
        // 4) Then the model's create hooks, observers and listeners, as
        //    `Model.create()` runs them, and encryption after those.
        const modelEncryptedKeys = encryptedKeysForModel(model)
        const hookedData = await applyDefinedSetters(data, model)
        const rawWriteData = toSnakeCaseKeys(applySetCasts(hookedData, model))
        const readBack = async (id: unknown): Promise<Record<string, unknown> | undefined> => {
          try {
            return await dynamicDb().selectFrom(table).where({ id }).executeTakeFirst()
          }
          catch {
            // Fall back to returning what was written
            return undefined
          }
        }

        const { stored, touched } = await createThroughModel(model, rawWriteData, encryptRow, async (writeData) => {
          const insertBuilder = dynamicDb().insertInto(table).values(writeData) as DynamicQuery & { returningAll?: () => DynamicQuery }
          const canReturning = typeof insertBuilder.returningAll === 'function' && dialectCapabilities(queryBuilderConfig.dialect).wire !== 'mysql'
          if (canReturning)
            return await insertBuilder.returningAll!().executeTakeFirst() ?? writeData

          const result = await insertBuilder.execute()
          // Only read back by explicit insert ID — never fall back to raw `result`
          // (on Postgres `execute()` returns affected row count `1`, which would fetch row #1!).
          const rawId = result?.lastInsertRowid ?? result?.insertId
          const lastId = (typeof rawId === 'number' || typeof rawId === 'bigint' || typeof rawId === 'string') && String(rawId) !== '0'
            ? rawId
            : null
          if (lastId == null)
            return writeData

          return await readBack(lastId) ?? { ...writeData, id: lastId }
        })
        let created = touched && stored.id != null ? await readBack(stored.id) ?? stored : stored

        if (modelEncryptedKeys.length)
          created = await decryptRowForRead(created, modelEncryptedKeys, { model: modelName, table })
        return jsonResponse({ data: stripHidden(applyReadCasts(created, model), hiddenFields) }, 201)
      }
      catch (err) {
        if (isCancelledWrite(err))
          return jsonResponse({ error: `${modelName} was not created: a listener cancelled the create` }, 409)
        // A state the model's machine does not know, refused as `Model.create()` refuses it.
        if (err instanceof InvalidTransitionError)
          return jsonResponse({ error: err.message }, 422)
        // Maps HttpError-likes through, unique violations -> 409 (clean
        // message, no driver text leak), everything else -> 500. See #1957.
        const { status, body } = mapWriteError(err, modelName, 'create')
        return jsonResponse(body, status)
      }
    }), abilities.store)
  }

  // PUT/PATCH /api/{uri}/{id} — update record
  if (!skipMutatingRoutes && enabledRoutes.includes('update')) {
    const updateHandler = async (req: EnhancedRequest) => {
      try {
        const id = coerceId(req.params?.id)
        if (id == null) {
          return jsonResponse({ error: 'Invalid ID parameter' }, 400)
        }

        const body = await getRequestBody(req)
        const safeBody = dropHiddenInputs(body, writableHiddenFields)
        const data = filterFillable(safeBody, fillableFields)

        // Apply authedFill.updating stamps authoritatively so clients cannot
        // override server-stamped ownership or actor columns.
        const authedUser = await authedUserFromRequest(req)

        if (authedUser) {
          const stamped = await resolveAuthedFill(model, 'updating', authedUser, req)

          for (const [k, v] of Object.entries(stamped)) {
            if (v !== undefined && v !== null) {
              const snakeK = toSnakeCase(k)

              for (const existingKey of Object.keys(data)) {
                if (toSnakeCase(existingKey) === snakeK && existingKey !== k)
                  delete data[existingKey]
              }

              data[k] = v
            }
          }
        }

        if (Object.keys(data).length === 0) {
          return jsonResponse({ error: 'No fillable fields provided' }, 422)
        }

        // Run declared validation rules. Partial updates only validate fields
        // the caller actually sent — see validateWriteBody for the rule.
        const v = validateWriteBody(data, model, 'updating')
        if (!v.valid) return jsonResponse({ success: false, message: 'Validation failed', errors: v.errors }, 422)

        const updateUsesSoftDeletes = modelUsesSoftDeletes(model)
        const updateTenancyCfg = resolveTenancyConfig(model.traits as Record<string, unknown> | undefined)
        const updateOptLockCfg = resolveOptimisticLockingConfig(model.traits as Record<string, unknown> | undefined)
        const activeUpdateTenant = updateTenancyCfg && !Tenancy.isSuspended() ? Tenancy.current() : null
        if (updateTenancyCfg && !Tenancy.isSuspended() && activeUpdateTenant === null && updateTenancyCfg.required) {
          return jsonResponse({ error: 'Tenant context required' }, 403)
        }

        // 404 fast if the row doesn't exist — previously the UPDATE silently
        // matched zero rows and we returned the request body as if it had
        // succeeded, which masked legit "deleted between read and write" bugs.
        let existingQuery = dynamicDb().selectFrom(table).where({ id })
        if (updateTenancyCfg && !Tenancy.isSuspended() && activeUpdateTenant !== null)
          existingQuery = existingQuery.where(updateTenancyCfg.column, '=', activeUpdateTenant)
        const existing = await existingQuery.executeTakeFirst()
        if (!existing || (updateUsesSoftDeletes && (existing as Record<string, unknown>).deleted_at != null)) {
          return jsonResponse({ error: `${modelName} not found` }, 404)
        }

        const own = await resolveOwnership(model, authedUser, req)

        if (own.enforced && !own.bypass) {
          if (!authedUser) return jsonResponse({ error: 'Auth required' }, 401)

          const rowOwner = (existing as Record<string, unknown>)[own.field]
          if (!ownsRow(rowOwner, own.value)) {
            // Return 404 (matching show) so callers cannot probe foreign record IDs
            return jsonResponse({ error: `${modelName} not found` }, 404)
          }

          const submittedOwnerKey = Object.keys(data).find(k => toSnakeCase(k) === toSnakeCase(own.field))
          if (submittedOwnerKey !== undefined && !ownsRow(data[submittedOwnerKey], own.value)) {
            return jsonResponse({ error: `Cannot reassign ${modelName} ownership` }, 403)
          }
        }

        if (updateTenancyCfg && !Tenancy.isSuspended() && activeUpdateTenant !== null) {
          const submittedTenantKey = Object.keys(data).find(k => toSnakeCase(k) === updateTenancyCfg.column)
          if (submittedTenantKey !== undefined && String(data[submittedTenantKey]) !== String(activeUpdateTenant)) {
            return jsonResponse({ error: `Cannot reassign ${modelName} tenant` }, 403)
          }
        }

        const refusedUpdate = await policyRefusal(modelName, 'update', req, existing)
        if (refusedUpdate) return refusedUpdate

        // Verify any updated belongsTo foreign key targets a parent row owned by the caller.
        const parentRefusal = await verifyBelongsToOwnership(model, data, models, authedUser, req)
        if (parentRefusal) return parentRefusal

        const modelEncryptedKeys = encryptedKeysForModel(model)
        const hookedData = await applyDefinedSetters(data, model)
        const changes = toSnakeCaseKeys(applySetCasts(hookedData, model))
        // Columns the write itself owns, so the hooks are not handed them as changes.
        const stamps: Record<string, unknown> = {}
        if (model.traits?.useTimestamps !== false)
          stamps.updated_at = writeTimestamp()

        // Enforce optimistic locking version check when declared
        let expectedVersion: number | undefined

        if (updateOptLockCfg) {
          const vCol = updateOptLockCfg.column
          const clientVer = body[vCol] ?? body[vCol.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase())]
          const currentVer = Number((existing as Record<string, unknown>)[vCol] ?? 1)
          expectedVersion = clientVer !== undefined && clientVer !== null ? Number(clientVer) : currentVer

          if (!Number.isFinite(expectedVersion) || expectedVersion !== currentVer) {
            return jsonResponse({ error: `${modelName} was modified concurrently; please reload and retry.` }, 409)
          }

          stamps[vCol] = currentVer + 1
        }

        // Through the model's lifecycle, so its update hooks, observers,
        // `<model>:updated` listeners, audit trail and search index see a
        // write made here as they see `row.update(data)`.
        let written: Record<string, unknown> = {}
        const updatedRow = await updateThroughModel(model, existing as Record<string, unknown>, changes, encryptRow, async (columns) => {
          written = { ...columns, ...stamps }
          // Predicate-scoped UPDATE eliminates TOCTOU races on ownership, tenancy,
          // soft-delete state, and optimistic-lock version.
          const scoped = (query: DynamicQuery): DynamicQuery => {
            let q = query.where({ id })
            if (updateUsesSoftDeletes)
              q = q.whereNull('deleted_at')
            if (updateTenancyCfg && !Tenancy.isSuspended() && activeUpdateTenant !== null)
              q = q.where(updateTenancyCfg.column, '=', activeUpdateTenant)

            if (own.enforced && !own.bypass && own.value != null) {
              q = Array.isArray(own.value)
                ? q.where(own.field, 'in', own.value)
                : q.where(own.field, '=', own.value)
            }

            return q
          }
          let updateQuery = scoped(dynamicDb().updateTable(table).set(written))
          if (updateOptLockCfg && expectedVersion !== undefined)
            updateQuery = updateQuery.where(updateOptLockCfg.column, '=', expectedVersion)

          if (mutationCount(await updateQuery.execute()) > 0)
            return written
          // MySQL counts the rows an UPDATE changed, so a row that already held
          // these values reports 0 as a missing one does. A versioned write
          // always changes its row.
          const unchanged = !updateOptLockCfg
            && dialectCapabilities(queryBuilderConfig.dialect).wire === 'mysql'
            && await scoped(dynamicDb().selectFrom(table)).executeTakeFirst()
          return unchanged ? written : null
        })

        if (!updatedRow) {
          return jsonResponse({ error: updateOptLockCfg ? `${modelName} was modified concurrently; please reload and retry.` : `${modelName} not found` }, updateOptLockCfg ? 409 : 404)
        }

        // Return the full updated record
        let updated: Record<string, unknown> = { ...existing, ...written }

        try {
          const fetched = await dynamicDb().selectFrom(table).where({ id }).executeTakeFirst()
          if (fetched) updated = fetched
        } catch {
          // Fall back to merging known existing + diff
        }

        if (modelEncryptedKeys.length)
          updated = await decryptRowForRead(updated, modelEncryptedKeys, { model: modelName, table })
        return jsonResponse({ data: stripHidden(applyReadCasts(updated, model), hiddenFields) })
      }
      catch (err) {
        if (isCancelledWrite(err))
          return jsonResponse({ error: `${modelName} was not updated: a listener cancelled the update` }, 409)
        // See store handler — same classification, 'update' verb. #1957.
        const { status, body } = mapWriteError(err, modelName, 'update')
        return jsonResponse(body, status)
      }
    }

    if (!routeClaimed('PUT', `${basePath}/{id}`)) {
      applyMiddleware(route.put(`${basePath}/{id}`, updateHandler), abilities.update)
    }

    if (!routeClaimed('PATCH', `${basePath}/{id}`)) {
      applyMiddleware(route.patch(`${basePath}/{id}`, updateHandler), abilities.update)
    }
  }

  // DELETE /api/{uri}/{id} — delete record (or soft-delete if model has useSoftDeletes/softDeletable).
  const usesSoftDeletes = modelUsesSoftDeletes(model)

  if (!skipMutatingRoutes && enabledRoutes.includes('destroy') && !routeClaimed('DELETE', `${basePath}/{id}`)) {
    applyMiddleware(route.delete(`${basePath}/{id}`, async (req: EnhancedRequest) => {
      try {
        const id = coerceId(req.params?.id)
        if (id == null) {
          return jsonResponse({ error: 'Invalid ID parameter' }, 400)
        }

        const destroyTenancyCfg = resolveTenancyConfig(model.traits as Record<string, unknown> | undefined)
        const activeDestroyTenant = destroyTenancyCfg && !Tenancy.isSuspended() ? Tenancy.current() : null
        if (destroyTenancyCfg && !Tenancy.isSuspended() && activeDestroyTenant === null && destroyTenancyCfg.required) {
          return jsonResponse({ error: 'Tenant context required' }, 403)
        }

        // Need the row both for the 404 fast-path and the ownership check.
        let existingQuery = dynamicDb().selectFrom(table).where({ id })
        if (destroyTenancyCfg && !Tenancy.isSuspended() && activeDestroyTenant !== null)
          existingQuery = existingQuery.where(destroyTenancyCfg.column, '=', activeDestroyTenant)
        const existing = await existingQuery.executeTakeFirst()
        if (!existing || (usesSoftDeletes && (existing as Record<string, unknown>).deleted_at != null)) {
          return jsonResponse({ error: `${modelName} not found` }, 404)
        }

        const authedUser = await authedUserFromRequest(req)
        const own = await resolveOwnership(model, authedUser, req)

        if (own.enforced && !own.bypass) {
          if (!authedUser) return jsonResponse({ error: 'Auth required' }, 401)

          const rowOwner = (existing as Record<string, unknown>)[own.field]
          if (!ownsRow(rowOwner, own.value)) {
            // Return 404 (matching show/update) to avoid cross-tenant ID enumeration
            return jsonResponse({ error: `${modelName} not found` }, 404)
          }
        }

        const refusedDelete = await policyRefusal(modelName, 'delete', req, existing)
        if (refusedDelete) return refusedDelete

        // Through the model's lifecycle, so its delete hooks, observers,
        // `<model>:deleted` listeners, cascade, audit trail and search index
        // see a delete made here as they see `Model.delete(id)`.
        await deleteThroughModel(model, dynamicDb(), [existing as Record<string, unknown>], usesSoftDeletes, async (conn, now) => {
          if (!usesSoftDeletes) {
            let delQ = conn.deleteFrom(table).where({ id })
            if (destroyTenancyCfg && !Tenancy.isSuspended() && activeDestroyTenant !== null)
              delQ = delQ.where(destroyTenancyCfg.column, '=', activeDestroyTenant)

            if (own.enforced && !own.bypass && own.value != null) {
              delQ = Array.isArray(own.value)
                ? delQ.where(own.field, 'in', own.value)
                : delQ.where(own.field, '=', own.value)
            }

            return delQ.execute()
          }

          let softDelQ = conn.updateTable(table)
            .set({ deleted_at: now, updated_at: now })
            .where({ id })
            .whereNull('deleted_at')
          if (destroyTenancyCfg && !Tenancy.isSuspended() && activeDestroyTenant !== null)
            softDelQ = softDelQ.where(destroyTenancyCfg.column, '=', activeDestroyTenant)

          if (own.enforced && !own.bypass && own.value != null) {
            softDelQ = Array.isArray(own.value)
              ? softDelQ.where(own.field, 'in', own.value)
              : softDelQ.where(own.field, '=', own.value)
          }

          return softDelQ.execute()
        })

        return new Response(null, { status: 204 })
      }
      catch (err) {
        if (isCancelledWrite(err))
          return jsonResponse({ error: `${modelName} was not deleted: a listener cancelled the delete` }, 409)

        if (err instanceof HttpError) {
          const body: Record<string, unknown> = { error: err.message }
          if (err.details !== undefined) body.details = err.details
          return jsonResponse(body, err.status || 400)
        }

        return serverErrorResponse(`Failed to delete ${modelName}`, err)
      }
    }), abilities.destroy)
  }

  // POST /api/{uri}/bulk-delete — delete multiple records (also soft-aware,
  // also ownership-checked per row).
  if (!skipMutatingRoutes && enabledRoutes.includes('destroy') && !routeClaimed('POST', `${basePath}/bulk-delete`)) {
    applyMiddleware(route.post(`${basePath}/bulk-delete`, async (req: EnhancedRequest) => {
      try {
        const body = await getRequestBody(req)
        const ids = body?.ids

        if (!Array.isArray(ids) || ids.length === 0) {
          return jsonResponse({ error: 'An array of IDs is required' }, 422)
        }

        // Limit bulk operations to 100 records
        if (ids.length > 100) {
          return jsonResponse({ error: 'Cannot delete more than 100 records at once' }, 422)
        }

        // Coerce + validate each ID before opening any transactions.
        // A single bad ID inside a 100-element batch previously fell through
        // to a SQL syntax error after partial deletes had already committed.
        const validIds: Array<number | string> = []
        const invalidIds: unknown[] = []

        for (const raw of ids) {
          const coerced = coerceId(raw)
          if (coerced != null) validIds.push(coerced)
          else invalidIds.push(raw)
        }

        if (invalidIds.length > 0) {
          return jsonResponse({ error: 'Invalid IDs in batch', invalid: invalidIds }, 422)
        }

        const authedUser = await authedUserFromRequest(req)
        const own = await resolveOwnership(model, authedUser, req)

        const bulkTenancyCfg = resolveTenancyConfig(model.traits as Record<string, unknown> | undefined)
        const activeBulkTenant = bulkTenancyCfg && !Tenancy.isSuspended() ? Tenancy.current() : null
        if (bulkTenancyCfg && !Tenancy.isSuspended() && activeBulkTenant === null && bulkTenancyCfg.required) {
          return jsonResponse({ error: 'Tenant context required' }, 403)
        }

        const needPolicies = await hasPolicyFor(modelName)

        if (own.enforced && !own.bypass) {
          if (!authedUser) return jsonResponse({ error: 'Auth required' }, 401)
          if (own.value == null) return jsonResponse({ error: 'Caller has no ownership identity' }, 403)
        }
        // For ownership-enforced models, refuse the whole batch if any row
        // isn't owned by the caller. Partial deletes are worse than nothing.
        // Fetch ONLY the requested IDs (never the entire table), once: the
        // ownership check, the policy and the model's delete hooks share them.
        let fetchQuery = dynamicDb().selectFrom(table).whereIn('id', validIds)
        if (usesSoftDeletes)
          fetchQuery = fetchQuery.whereNull('deleted_at')
        if (bulkTenancyCfg && activeBulkTenant !== null)
          fetchQuery = fetchQuery.where(bulkTenancyCfg.column, '=', activeBulkTenant)
        const fetchedRows = (await fetchQuery.execute()) as Array<Record<string, unknown>>

        if (own.enforced && !own.bypass) {
          const ownedIds = new Set(
            fetchedRows
              .filter(r => ownsRow(r[own.field], own.value))
              .map(r => String(r.id)),
          )
          const notOwned = validIds.filter(id => !ownedIds.has(String(id)))
          if (notOwned.length > 0)
            return jsonResponse({ error: `Cannot delete ${modelName} you don't own`, ids: notOwned }, 403)
        }

        if (needPolicies) {
          const byId = new Map<string, Record<string, unknown>>()
          for (const row of fetchedRows)
            byId.set(String(row.id), row)
          const refusedRows: Array<string | number> = []

          for (const id of validIds) {
            const row = byId.get(String(id))
            if (!row) continue

            if (await policyRefusal(modelName, 'delete', req, row))
              refusedRows.push(id)
          }

          if (refusedRows.length > 0)
            return jsonResponse({ error: `Cannot delete ${modelName} this policy refuses`, ids: refusedRows }, 403)
        }

        const applyDelete = async (conn: DynamicDb, now: string) => {
          let mut = usesSoftDeletes
            ? conn.updateTable(table).set({ deleted_at: now, updated_at: now }).where('id', 'in', validIds)
            : conn.deleteFrom(table).where('id', 'in', validIds)
          if (usesSoftDeletes)
            mut = mut.whereNull('deleted_at')
          if (bulkTenancyCfg && activeBulkTenant !== null)
            mut = mut.where(bulkTenancyCfg.column, '=', activeBulkTenant)

          if (own.enforced && !own.bypass) {
            mut = Array.isArray(own.value)
              ? mut.where(own.field, 'in', own.value)
              : mut.where(own.field, '=', own.value)
          }

          return mut.execute()
        }

        const dbConn = dynamicDb() as DynamicDb & { transaction?: <T>(fn: (tx: DynamicDb) => Promise<T>) => Promise<T> }

        if (fetchedRows.length > 0) {
          if (typeof dbConn.transaction === 'function')
            await dbConn.transaction(async tx => deleteThroughModel(model, tx, fetchedRows, usesSoftDeletes, applyDelete))
          else
            await deleteThroughModel(model, dbConn, fetchedRows, usesSoftDeletes, applyDelete)
        }

        return jsonResponse({ message: `Successfully deleted ${fetchedRows.length} ${uri}` })
      }
      catch (err) {
        if (isCancelledWrite(err))
          return jsonResponse({ error: `No ${uri} were deleted: a listener cancelled the delete` }, 409)

        if (err instanceof HttpError) {
          const body: Record<string, unknown> = { error: err.message }
          if (err.details !== undefined) body.details = err.details
          return jsonResponse(body, err.status || 400)
        }

        return serverErrorResponse(`Failed to bulk delete ${uri}`, err)
      }
    // Bulk delete is a destroy: one request, many rows, same ability.
    }), abilities.destroy)
  }
}

// One line, after every model, rather than one per model. The sibling warning
// about public reads was demoted to `debug` because 15 lines on every boot
// about intended behaviour is how a warning stops being read; this set is four
// times larger.
{
  const report = describeUnscopedMutatingModels(unscopedMutatingModels, rowScopingPolicy)
  if (report)
    log.warn(report)

  const readReport = describeUnscopedReadModels(unscopedReadModels, rowScopingPolicy)
  if (readReport)
    log.warn(readReport)

  const contradictions = describeContradictoryRoleGates(contradictoryRoleGates)
  if (contradictions)
    log.warn(contradictions)

  const unrestricted = describeUnrestrictedAuthWrites(unrestrictedAuthWriteModels)
  if (unrestricted)
    log.warn(unrestricted)
}

export default route

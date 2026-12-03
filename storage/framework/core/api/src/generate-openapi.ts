import { path } from '@stacksjs/path'
import type { SchemaObject } from './generate-types'
import type { OpenApiSecurityConfig, SecuritySchemeObject } from './openapi-security'
import { defaultSecuritySchemes, operationSecurity, securityResponses } from './openapi-security'

interface OpenApiPathItem {
  [method: string]: {
    summary?: string
    operationId?: string
    parameters?: Array<{ name: string, in: string, required: boolean, schema: SchemaObject, description?: string }>
    responses: Record<string, {
      description: string
      content?: Record<string, { schema?: SchemaObject }>
      headers?: Record<string, { description: string, schema?: SchemaObject }>
    }>
    requestBody?: { content: Record<string, { schema?: SchemaObject }>, required?: boolean }
    /** Alternatives, each an AND of schemes; `[]` marks a public operation. */
    security?: Array<Record<string, string[]>>
    /** Token abilities the operation requires (`abilities:` middleware). */
    'x-required-scopes'?: string[]
  }
}

interface OpenApiSpec {
  openapi: string
  info: { title: string, version: string }
  paths: Record<string, OpenApiPathItem>
  components: { schemas: Record<string, SchemaObject>, securitySchemes?: Record<string, SecuritySchemeObject> }
}

/**
 * Map a Stacks validation rule to an OpenAPI 3.0 schema fragment.
 *
 * A validator is not formally typed at this boundary, so this reads the shape
 * it actually has: `name` for the type, `rules[]` for the chained constraints
 * and their params, `allowedValues` for an enum, `isRequired` for presence.
 * Best-effort - anything unrecognised falls through as `{ type: 'string' }` so
 * the spec stays valid even when the rule cannot be described precisely.
 */
export function ruleToSchema(rule: unknown): Record<string, unknown> {
  if (!rule || typeof rule !== 'object') return { type: 'string' }
  const r = rule as Record<string, unknown>

  /*
   * Read the validator's own shape: `name`, `rules[]`, `allowedValues`.
   *
   * This used to duck-type `_type` / `_min` / `_email` / `_enum`, none of which
   * the validation library has - so every field in every document came out as
   * `{ type: 'string' }` with no constraints, including the numbers. A document
   * that types everything as a string is worse than one that says nothing: a
   * client generated from it compiles, and then sends `"12"` where the server
   * wanted `12`.
   *
   * The underscore fields are still read as a fallback. If some validator
   * somewhere really does use them, describing it is better than not.
   */
  const rules = Array.isArray(r.rules) ? (r.rules as Array<Record<string, unknown>>) : []
  const named = (name: string) => rules.find(entry => entry.name === name)
  const parameter = (name: string, key: string): number | undefined => {
    const value = (named(name)?.params as Record<string, unknown> | undefined)?.[key]
    return typeof value === 'number' ? value : undefined
  }

  const type = (r.name as string) ?? (r._type as string) ?? 'string'
  const out: Record<string, unknown> = { type: type === 'enum' ? 'string' : type }

  const min = parameter('min', 'min') ?? (typeof r._min === 'number' ? r._min : undefined)
  const max = parameter('max', 'max') ?? (typeof r._max === 'number' ? r._max : undefined)

  // A string's bound is a length and a number's is a value. Emitting
  // `minimum: 3` for a string is not merely unhelpful, it is a constraint a
  // strict validator will try to enforce against text.
  if (min !== undefined) out[type === 'string' ? 'minLength' : 'minimum'] = min
  if (max !== undefined) out[type === 'string' ? 'maxLength' : 'maximum'] = max

  if (named('email') || r._email) out.format = 'email'
  if (named('url') || r._url) out.format = 'uri'
  if (named('uuid') || r._uuid) out.format = 'uuid'

  const allowed = Array.isArray(r.allowedValues) ? r.allowedValues : Array.isArray(r._enum) ? r._enum : null
  if (allowed) out.enum = allowed

  return out
}

/** Whether a rule says the field must be present. */
export function ruleIsRequired(rule: unknown): boolean {
  if (!rule || typeof rule !== 'object') return false
  const r = rule as Record<string, unknown>

  return Boolean(r.isRequired ?? r._required)
}

function snakeCase(value: string): string {
  return value.replace(/([a-z\d])([A-Z])/g, '$1_$2').replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').toLowerCase()
}

/** Convert a defineModel() definition into its public response schema. */
export function modelDefinitionToSchema(model: Record<string, any>): SchemaObject {
  const properties: Record<string, SchemaObject> = {
    id: { type: 'integer' },
  }
  const required = ['id']

  if (model.traits?.useUuid) {
    properties.uuid = { type: 'string', format: 'uuid' }
    required.push('uuid')
  }

  for (const [name, attribute] of Object.entries(model.attributes ?? {}) as Array<[string, Record<string, any>]>) {
    if (attribute.hidden === true) continue
    const key = snakeCase(name)
    properties[key] = ruleToSchema(attribute.validation?.rule) as SchemaObject
    if (attribute.required === true) required.push(key)
  }

  for (const relation of model.belongsTo ?? []) {
    if (typeof relation !== 'string' || !relation.trim()) continue
    const key = `${snakeCase(relation.trim())}_id`
    properties[key] ??= { type: 'integer' }
  }

  if (model.traits?.useTimestamps !== false) {
    properties.created_at = { type: 'string', format: 'date-time' }
    properties.updated_at = { type: 'string', format: 'date-time' }
  }
  if (model.traits?.useSoftDeletes)
    properties.deleted_at = { type: 'string', format: 'date-time', nullable: true }

  return { type: 'object', properties, required: [...new Set(required)] }
}

function modelApiPath(model: Record<string, any>): string | null {
  const api = model.traits?.useApi
  if (!api || typeof api !== 'object' || !api.uri) return null
  const prefix = String(api.prefix || '').replace(/^\/+|\/+$/g, '')
  const uri = String(api.uri).replace(/^\/+|\/+$/g, '')
  return `/api/${prefix ? `${prefix}/` : ''}${uri}`
}

/**
 * Try to resolve an action's validations object given its handler
 * path string (e.g. 'Actions/CreatePostAction'). Returns `null` on
 * any resolution failure so generation never crashes the spec build.
 */
type ResponseMap = Record<string, {
  description: string
  content?: Record<string, { schema?: SchemaObject }>
  headers?: Record<string, { description: string, schema?: SchemaObject }>
}>

/**
 * The answers an operation documents: the defaults, plus whatever the action
 * says about itself.
 *
 * **Merged over the defaults rather than replacing them.** An action that
 * documents its 200 and its 404 still answers 422 for a bad request and 500
 * when something breaks, and a document that drops those because the author
 * wrote down two is less accurate than one that never let them write anything.
 *
 * A row without a `description` is ignored. A status with no sentence beside it
 * is one a reader skims past, and emitting it makes the document longer without
 * making it more useful.
 *
 * Headers apply to every answer, which is what a header on a response *is*:
 * rate-limit headers ride on the 200 and on the 429 alike, and a client reading
 * them only on success backs off exactly when it should not.
 */
export function describedResponses(action: Record<string, unknown> | null, base: ResponseMap): ResponseMap {
  const responses: ResponseMap = { ...base }
  const documented = action?.responses

  if (documented && typeof documented === 'object') {
    for (const [status, answer] of Object.entries(documented as Record<string, unknown>)) {
      const shape = answer as { description?: unknown, schema?: unknown, contentType?: unknown }

      if (!shape || typeof shape !== 'object' || typeof shape.description !== 'string')
        continue

      // An error body is often not plain JSON: `application/problem+json`
      // (RFC 9457) is the usual case, and a client keys its parser on it.
      const contentType = typeof shape.contentType === 'string' && shape.contentType ? shape.contentType : 'application/json'
      responses[String(status)] = {
        description: shape.description,
        ...(shape.schema && typeof shape.schema === 'object'
          ? { content: { [contentType]: { schema: shape.schema as SchemaObject } } }
          : {}),
      }
    }
  }

  // The default 422 describes the router's own validation body. An action with
  // a `validationResponse` answers a failed validation in a shape of its own,
  // under whatever status it chose, so the default would document a response
  // it never sends. It stays only if the action documents a 422 itself.
  const ownValidation = typeof action?.validationResponse === 'function'
  const documents422 = !!documented && typeof documented === 'object' && '422' in (documented as Record<string, unknown>)
  if (ownValidation && !documents422)
    delete responses['422']

  const headers = action?.responseHeaders

  if (headers && typeof headers === 'object') {
    const described: Record<string, { description: string, schema?: SchemaObject }> = {}

    for (const [name, header] of Object.entries(headers as Record<string, unknown>)) {
      const shape = header as { description?: unknown, schema?: unknown }

      if (!shape || typeof shape !== 'object' || typeof shape.description !== 'string')
        continue

      described[name] = {
        description: shape.description,
        ...(shape.schema && typeof shape.schema === 'object' ? { schema: shape.schema as SchemaObject } : {}),
      }
    }

    if (Object.keys(described).length > 0) {
      for (const status of Object.keys(responses))
        responses[status] = { ...responses[status]!, headers: described }
    }
  }

  return responses
}

/**
 * The action a route was registered with, or null.
 *
 * Was `loadActionValidations`, which returned only the validations and threw
 * everything else away - so documenting a response meant either a second
 * import of the same file or a second convention for where the answer lives.
 * Returning the action lets one read answer both questions.
 */
async function loadAction(handlerPath: string): Promise<Record<string, unknown> | null> {
  /*
   * Any handler that resolves to a file under `app/` or the framework
   * defaults, not only one whose path happens to contain `Actions`.
   *
   * That substring check quietly excluded every action registered from a
   * sibling directory - `'Mcp/McpAction'`, `'Git/ReceivePack'` - which is a
   * layout the override model explicitly supports. `..` is refused because a
   * handler string is data from a route file and this ends in an `import`.
   */
  if (typeof handlerPath !== 'string' || !handlerPath || handlerPath.includes('..')) return null
  try {
    const { path: p } = await import('@stacksjs/path')
    const candidates = [
      p.appPath(`${handlerPath}.ts`),
      p.defaultsPath(`app/${handlerPath}.ts`),
    ]
    for (const candidate of candidates) {
      try {
        const file = Bun.file(candidate)
        if (!(await file.exists())) continue
        const mod = await import(candidate)
        const action = (mod as { default?: unknown }).default

        return action && typeof action === 'object' ? (action as Record<string, unknown>) : null
      }
      catch { /* try next candidate */ }
    }
  }

  catch { /* path package or fs unavailable — best-effort */ }
  return null
}

/**
 * Build an OpenAPI 3.0 spec from the live route registry.
 *
 * The previous shape called `route.routes()` (which doesn't exist —
 * `routes` is a getter, not a callable) and read fields like
 * `route.url`, `route.statusCode`, `route.responseSchema` that the
 * underlying bun-router doesn't actually expose. This rewrite uses
 * `listRegisteredRoutes()` (the canonical introspection helper) and
 * derives request schemas from each action's `validations` block when
 * available.
 *
 * Without `Action.validations`, the spec lists the path + parameters
 * but omits a request body schema — that's still useful for clients
 * that just want to know what endpoints exist.
 */
export async function generateOpenApi(options: {
  write?: boolean
  /**
   * Produce the canonical, machine-independent document.
   *
   * The committed `storage/framework/api/openapi.json` is compared byte for
   * byte against a fresh generation, so anything that varies by machine or by
   * run makes the check either fail for everyone or pass for nobody. Portable
   * mode pins those inputs and refuses to emit a document it cannot vouch for.
   *
   * Defaults to true, because every path that produces or verifies the shared
   * artifact must agree. Only the live `GET /__openapi.json` route wants the
   * app-flavoured variant, and it opts out explicitly.
   */
  portable?: boolean
} = {}): Promise<OpenApiSpec> {
  const portable = options.portable ?? true
  const { listRegisteredRoutes } = await import('@stacksjs/router')

  // `buddy generate:openapi` runs as its own one-shot CLI process — unlike
  // the real dev/prod server (see storage/framework/core/server/src/start.ts),
  // nothing has imported routes/api.ts (or the framework defaults, or the
  // useApi-generated ORM routes) yet, so routeMiddlewareRegistry is empty
  // and listRegisteredRoutes() below returns nothing. Load routes the same
  // way the server does, just without actually calling serve(). Best-effort
  // and idempotent-safe: if this ever runs inside an already-booted process
  // (routes already loaded), re-importing is a silent no-op per each
  // module's own import-cache semantics, not a duplicate-registration error.
  // A portable artifact has to describe the same API on every machine, and
  // some routes register only when the deployment is local: the framework's
  // `/install` and `/test-error` diagnostics do, deliberately, and an unset
  // environment name counts as local. So the generating machine silently
  // decided the contents. A developer whose `.env` resolves to a real
  // deployment emitted a spec without them; CI, which cannot decrypt `.env`
  // and therefore has no name at all, emitted one with them; and
  // `docs:artifacts:check` compared whichever was committed against its own
  // regeneration and called it stale. The gate could not be green in both
  // places at once, so it blocked every release until someone bypassed it.
  //
  // Pinned for the load rather than filtered from the output: the diagnostic
  // routes are never registered in the first place, so the spec, the types
  // and the client agree without any of them having to carry a list of which
  // paths are dev-only. The live `GET /__openapi.json` route asks for
  // `portable: false` and still describes the app as it is actually running.
  const pinnedEnv = portable ? process.env.APP_ENV : undefined
  const hadPinnedEnv = portable && 'APP_ENV' in process.env
  if (portable)
    process.env.APP_ENV = 'production'

  // Restored in a finally: a caller that catches the refusals below must not
  // be left with an APP_ENV this function set for its own route load.
  try {
    try {
      // Asked for rather than imported: `app/Routes.ts` is a manifest of which
      // route files to load, and it is optional - an app whose routes all live
      // in `routes/api.ts` is described completely by the default. Importing
      // the path directly threw "Cannot find module" for such an app, and the
      // refusal below then reported a broken route registry for a project that
      // simply did not carry the file.
      const { appRouteRegistry, loadRoutes } = await import('@stacksjs/router')
      await loadRoutes(await appRouteRegistry())
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // Warning and carrying on means a broken route registry silently yields a
      // SMALLER spec, and a smaller spec is indistinguishable from "routes were
      // deleted" in review. Refuse when the document is meant to be canonical.
      if (portable)
        throw new Error(`[generateOpenApi] Refusing to emit a partial spec: failed to load routes/api.ts + framework routes: ${message}`)
      console.warn(`[generateOpenApi] Failed to load routes/api.ts + framework routes: ${message}`)
    }
    try {
      // Package first, relative second. Each resolves in exactly one layout: the
      // specifier is the only form an installed app can follow (a spec generated
      // there used to silently omit every model's CRUD endpoints), and the
      // relative path is the only form that works on a clean checkout of THIS
      // repository, where `@stacksjs/orm`'s dist has not been built yet.
      // The specifier is held in a variable on purpose. Bun resolves a LITERAL
      // one while transpiling the module, so an unresolvable literal takes this
      // whole file down before any `try` around the await can run — which is how
      // a clean checkout (no built dist behind `@stacksjs/orm/routes`) produced a
      // spec missing far more than the ORM routes. Through a variable it is a
      // runtime resolution, and a runtime failure is catchable.
      const ormRoutesPackage = '@stacksjs/orm/routes'
      try {
        await import(ormRoutesPackage)
      }
      catch {
        await import('../../orm/routes')
      }
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (portable)
        throw new Error(`[generateOpenApi] Refusing to emit a partial spec: failed to load useApi-generated ORM routes: ${message}`)
      console.warn(`[generateOpenApi] Failed to load useApi-generated ORM routes: ${message}`)
    }
  }
  finally {
    if (portable) {
      if (hadPinnedEnv)
        process.env.APP_ENV = pinnedEnv
      else
        delete process.env.APP_ENV
    }
  }

  // The models whose APIs were generated, chosen exactly as `orm/routes` chose
  // them (`security.api.models`, `STACKS_MODEL_APIS`), so the spec documents no
  // schema for a model whose routes the app switched off. stacksjs/stacks#2866.
  let modelRegistry: Record<string, any> = {}
  let openapiSecurity: OpenApiSecurityConfig = {}
  try {
    const registryPackage = '@stacksjs/orm/model-registry'
    let registryModule: typeof import('../../orm/src/model-registry')
    try {
      registryModule = await import(registryPackage) as typeof registryModule
    }
    catch {
      registryModule = await import('../../orm/src/model-registry')
    }
    const registry = await registryModule.loadModelRegistryWithOrigins({
      defaultsRoot: path.defaultsPath('app/Models'),
      userRoot: path.projectPath('app/Models'),
    })
    let securityApi: { models?: unknown } | undefined
    try {
      securityApi = (await import(path.projectPath('config/security.ts'))).default?.api
      openapiSecurity = (securityApi as { openapi?: OpenApiSecurityConfig } | undefined)?.openapi ?? {}
    }
    catch {
      // No config/security.ts: the default selection, as orm/routes does.
    }
    const selection = registryModule.resolveModelApiSelection(securityApi?.models, process.env.STACKS_MODEL_APIS)
    modelRegistry = registryModule.selectApiModels(registry, selection).models
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (portable)
      throw new Error(`[generateOpenApi] Refusing to emit model-free schemas: ${message}`)
    console.warn(`[generateOpenApi] Failed to load model schemas: ${message}`)
  }

  // Convert `:id` to OpenAPI `{id}` up front, because that converted string is
  // what becomes a `spec.paths` key and therefore what has to be sorted. The
  // two orderings genuinely differ: `/api/queries/:id` sorts BEFORE
  // `/api/queries/dashboard` (`:` is 0x3A) while `/api/queries/{id}` sorts
  // AFTER it (`{` is 0x7B).
  const toOasPath = (p: string): string => p.replace(/(^|\/):(\w+)(?=$|\/)/g, '$1{$2}')

  // Sort before anything reads the list. Route registration order follows
  // import order, so without this the operationId collision suffixes below
  // (`_get`, `_get_2`) attach to whichever duplicate happened to register
  // first, and `spec.paths` serializes in that same incidental order. Two
  // machines then produce different bytes from identical sources.
  //
  // Plain comparison, not localeCompare: collation is locale-dependent, which
  // is exactly the class of variation this exists to remove.
  const routes = [...listRegisteredRoutes()]
    .map(route => ({ route, oasPath: toOasPath(route.path), method: route.method.toLowerCase() }))
    .sort((a, b) => {
      if (a.oasPath !== b.oasPath) return a.oasPath < b.oasPath ? -1 : 1
      return a.method < b.method ? -1 : a.method > b.method ? 1 : 0
    })

  if (portable && routes.length === 0) {
    throw new Error(
      '[generateOpenApi] Refusing to emit an empty spec: no routes were registered. '
      + 'This usually means route loading failed silently rather than that the app has no API.',
    )
  }

  // The live route reports the app's own name (config/app.ts `name`, which is
  // `env.APP_NAME ?? 'Stacks'`), because a developer pointing SwaggerUI at
  // their dev server wants to see their app.
  //
  // The canonical artifact must NOT: APP_NAME is per-machine and per-.env, so
  // whoever regenerated last would stamp their environment into a tracked file
  // and every other contributor's check would then disagree.
  let appName = 'Stacks API'
  if (!portable) {
    try {
      const { config } = await import('@stacksjs/config')
      if (config.app?.name) appName = `${config.app.name} API`
    }
    catch { /* best-effort — keep the generic fallback */ }
  }

  // The login cookie's name, for the cookie scheme. From committed config, so
  // it is the same on every machine.
  let cookieName = 'auth-token'
  let apiKeyHeader = 'X-Api-Key'
  try {
    const { config } = await import('@stacksjs/config')
    const authConfig = config.auth as { cookie?: { name?: unknown }, apiKeys?: { header?: unknown } } | undefined
    if (typeof authConfig?.cookie?.name === 'string' && authConfig.cookie.name.length > 0) cookieName = authConfig.cookie.name
    if (typeof authConfig?.apiKeys?.header === 'string' && authConfig.apiKeys.header.length > 0) apiKeyHeader = authConfig.apiKeys.header
  }
  catch { /* the default names */ }
  const availableSchemes: Record<string, SecuritySchemeObject> = { ...defaultSecuritySchemes(cookieName, apiKeyHeader), ...openapiSecurity.securitySchemes }
  const usedSchemes = new Set<string>()

  const spec: OpenApiSpec = {
    openapi: '3.0.0',
    info: { title: appName, version: '1.0.0' },
    paths: {},
    components: { schemas: {} },
  }

  const modelApis = Object.values(modelRegistry)
    .map(model => ({ name: String(model.name), path: modelApiPath(model), schema: modelDefinitionToSchema(model) }))
    .filter((entry): entry is { name: string, path: string, schema: SchemaObject } => entry.path !== null)
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)

  for (const model of modelApis) spec.components.schemas[model.name] = model.schema

  const operationIds = new Set<string>()
  for (const { route: r, oasPath, method } of routes) {
    if (!spec.paths[oasPath]) spec.paths[oasPath] = {}

    const paramNames: string[] = []
    for (const m of r.path.matchAll(/\{(\w+)\}/g)) {
      if (m[1]) paramNames.push(m[1])
    }
    for (const m of r.path.matchAll(/(?:^|\/):(\w+)(?=$|\/)/g)) {
      if (m[1]) paramNames.push(m[1])
    }

    // Try to resolve the action behind this route via the route name —
    // most projects use the convention `route.<METHOD>('/path', 'Actions/<Name>').name('foo')`
    // and the action lives at `app/Actions/<Name>.ts`. We only attempt
    // this for non-GET requests, since GET typically has no body.
    const preferredOperationId = r.name ?? `${method}_${oasPath.replace(/[^a-z0-9]/gi, '_')}`
    let operationId = preferredOperationId
    if (operationIds.has(operationId)) {
      operationId = `${preferredOperationId}_${method}`
      let suffix = 2
      while (operationIds.has(operationId)) operationId = `${preferredOperationId}_${method}_${suffix++}`
    }
    operationIds.add(operationId)
    const op: OpenApiPathItem[string] = {
      summary: r.name ?? r.path,
      operationId,
      parameters: paramNames.map(name => ({
        name,
        in: 'path',
        required: true,
        schema: { type: 'string' },
      })),
      responses: {
        200: {
          description: 'Successful response',
          content: { 'application/json': { schema: { type: 'object' } } },
        },
        422: { description: 'Validation failed' },
        500: { description: 'Server error' },
      },
    }

    const modelApi = modelApis.find(model => oasPath === model.path || oasPath === `${model.path}/{id}`)
    if (modelApi) {
      const dataSchema: SchemaObject = oasPath === modelApi.path && method === 'get'
        ? { type: 'array', items: modelApi.schema }
        : modelApi.schema
      op.responses[200]!.content = {
        'application/json': {
          schema: { type: 'object', properties: { data: dataSchema }, required: ['data'] },
        },
      }
      if (method === 'post' && oasPath === modelApi.path) {
        op.responses[201] = { ...op.responses[200]!, description: 'Created' }
        delete op.responses[200]
      }
    }

    /*
     * The action, from the handler the route was registered with.
     *
     * This used to title-case the route *name* into a guessed file path
     * (`posts.store` → `Actions/PostsStoreAction`), which meant an input schema
     * appeared only for routes that both carried a name and happened to follow
     * that convention. Every other endpoint was documented as accepting
     * nothing - not "unknown", *nothing* - and a client generated from the
     * document therefore took no arguments and could not call them.
     *
     * `handler` is the string the route was actually registered with, so this
     * is a lookup rather than a guess. An inline function handler has no file
     * to read, and reports nothing, which is honest.
     */
    /*
     * A route registered with the action object itself - the typed-router form
     * - already has it in hand and there is no file to look for. Preferred
     * over the handler string for exactly that reason, and it is what keeps
     * typed routes from being documented as taking no input at all.
     */
    const action = (r as { action?: Record<string, unknown> }).action
      ?? (r.handler ? await loadAction(r.handler) : null)
    const validations = action && typeof action.validations === 'object' && action.validations !== null
      ? action.validations as Record<string, unknown>
      : null

    op.responses = describedResponses(action, op.responses)

    // Who may call it, from the middleware on the route (stacksjs/stacks#3576).
    // A route with none authenticating is marked public explicitly, so a
    // client knows to send nothing rather than guessing.
    const security = operationSecurity(r.middleware, openapiSecurity)
    op.security = security.security
    for (const requirement of security.security) {
      for (const scheme of Object.keys(requirement)) usedSchemes.add(scheme)
    }
    if (security.scopes.length > 0) op['x-required-scopes'] = security.scopes
    for (const [status, response] of Object.entries(securityResponses(security))) {
      if (!op.responses[status]) op.responses[status] = response
    }

    /*
     * Headers the request carries, for endpoints whose inputs are not fields.
     *
     * An upload whose body is the file has nothing in `validations` to publish
     * - its name and its digest arrive as headers - so without these it
     * documents nothing at all and a caller reads the source instead. Declared
     * before the query parameters below, because a header is an input the same
     * way a query string is and the two lists are one list in OpenAPI.
     */
    const requestHeaders = (action as { requestHeaders?: Record<string, unknown> })?.requestHeaders

    if (requestHeaders && typeof requestHeaders === 'object') {
      for (const [name, header] of Object.entries(requestHeaders)) {
        const shape = header as { description?: unknown, required?: unknown, schema?: unknown }

        if (!shape || typeof shape !== 'object' || typeof shape.description !== 'string')
          continue

        op.parameters?.push({
          name,
          in: 'header',
          description: shape.description,
          required: shape.required === true,
          schema: (shape.schema && typeof shape.schema === 'object' ? shape.schema : { type: 'string' }) as SchemaObject,
        })
      }
    }

    if (validations && Object.keys(validations).length > 0) {
      const fields = Object.entries(validations).map(([field, def]) => {
        const rule = (def as { rule?: unknown })?.rule
        return { field, schema: ruleToSchema(rule), required: ruleIsRequired(rule) }
      })

      if (method === 'get' || method === 'head' || method === 'delete') {
        /*
         * Query parameters, not a body.
         *
         * A GET with a body is a request most intermediaries drop silently, so
         * a document that describes one produces a client that appears to work
         * locally and loses its arguments behind the first proxy. DELETE goes
         * the same way for the same reason.
         *
         * Path parameters are already in the list and win: a field that
         * appears in both is the same value, and declaring it twice makes the
         * document invalid.
         */
        const taken = new Set(paramNames)
        for (const { field, schema, required } of fields) {
          if (taken.has(field)) continue
          op.parameters?.push({ name: field, in: 'query', required, schema: schema as SchemaObject })
        }
      }
      else {
        const schema: Record<string, unknown> = { type: 'object', properties: {}, required: [] }
        const props = schema.properties as Record<string, unknown>
        const required = schema.required as string[]
        for (const field of fields) {
          props[field.field] = field.schema
          if (field.required) required.push(field.field)
        }
        if (required.length === 0) delete schema.required
        op.requestBody = {
          required: required.length > 0,
          content: { 'application/json': { schema } },
        }
      }
    }

    spec.paths[oasPath][method] = op
  }

  const securitySchemes = Object.fromEntries([...usedSchemes].sort().map(name => {
    const scheme = availableSchemes[name]
    if (!scheme)
      throw new Error(`[generateOpenApi] Middleware is mapped to the security scheme "${name}", which config/security.ts api.openapi.securitySchemes does not define.`)
    return [name, scheme]
  }))
  if (Object.keys(securitySchemes).length > 0) spec.components.securitySchemes = securitySchemes

  if (options.write !== false) {
    // Persist for build pipelines that want the file on disk; in dev,
    // the live route at GET /__openapi.json regenerates on every hit so
    // schema changes don't require a rebuild step.
    /*
     * `Bun.write` rather than a writer, because a writer does not truncate.
     *
     * A document that gets *shorter* - a route removed, a schema simplified -
     * was being written over a longer one, leaving the tail of the previous
     * file after the closing brace. The result parses as valid JSON followed by
     * garbage, so every consumer fails at once with "extra data" and no clue
     * which of them wrote it. The two lines below always used `Bun.write`,
     * which is why the types and the client never had this and the document
     * did.
     */
    await Bun.write(path.frameworkPath('api/openapi.json'), JSON.stringify(spec, null, 2))

    /*
     * The types and the client, from the same document, in the same step.
     *
     * Emitting them from a separate command is how they drift: the document
     * gets regenerated by whoever added a route, the client does not, and the
     * mismatch surfaces as a client that cannot call an endpoint that plainly
     * exists. One command means there is no version of "regenerated" that
     * leaves them disagreeing.
     */
    const { renderOpenApiTypes } = await import('./generate-types')
    const { renderApiClient } = await import('./generate-client')

    await Bun.write(path.frameworkPath('api/api-types.ts'), renderOpenApiTypes(spec))
    await Bun.write(path.frameworkPath('api/client.ts'), renderApiClient(spec, { name: spec.info.title }))
  }

  return spec
}

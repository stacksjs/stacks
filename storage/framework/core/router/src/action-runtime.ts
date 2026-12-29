/**
 * Action/controller resolution, action wrapping, form refusal/notice flow,
 * Laravel-style Precognition, and response streaming.
 *
 * Extracted from `stacks-router.ts` and loaded lazily on first action/string
 * route, form validation refusal, precognition probe, or stream call so cold
 * HTTP server startup skips parsing ~38 KB of cold runtime code.
 */

import type { ActionValidations } from '@stacksjs/actions'
import type { EnhancedRequest } from '@stacksjs/bun-router/runtime'
import { response } from '@stacksjs/bun-router/runtime'
import { lstatSync, statSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import { log } from '@stacksjs/logging/runtime'
import { appPath, projectPath, storagePath } from '@stacksjs/path/project'
import type { RequestInstance } from '@stacksjs/types'
import type { StacksRequest } from './middleware'
import { isApiRequest, JSON_CONTENT_TYPE } from './api-shape'
import { problemDetailsBody, wantsProblemJson } from './error-body'
import { type FormRefusal, formRefusalOf } from './refuse'
import './request-augmentation'
import type {
  ActionValidationEntry,
  CompiledActionValidationEntries,
} from './action-validation'

export type RouteHandlerFn = (_req: EnhancedRequest) => Response | Promise<Response>
export type ValidationResponder = (errors: Record<string, string[]>, request: StacksRequest) => Response

/**
 * Minimal structural HTTP request shape shared by every request type in Stacks
 * (`StacksRequest`, `EnhancedRequest`, `RequestInstance<...>`, `InferRequest<...>`,
 * and Web `Request`).
 *
 * Used as the bivariant parameter bound on {@link RouterAction} so typed
 * `new Action({...})` instances (whose callbacks take `InferRequest<...>`) and
 * plain `StacksRequest` / `EnhancedRequest` action objects all satisfy
 * `RouterAction` without `any`, while non-HTTP handlers (such as event-only
 * actions or arbitrary functions) remain rejected.
 */
export interface RouterActionRequest {
  readonly url: string
  readonly method: string
  readonly headers: Headers
}

export type ActionNoticeCallback<TReq extends RouterActionRequest = RouterActionRequest> = {
  bivarianceHack(result: unknown, req: TReq): string | null | undefined
}['bivarianceHack']

export interface RouterAction<TReq extends RouterActionRequest = RouterActionRequest> {
  handle(req: TReq): unknown
  validations?: ActionValidations
  authorize?(req: TReq): unknown
  before?(req: TReq): unknown
  skipCsrf?: boolean
  csrf?: boolean
  apiResponse?: boolean
  /** How this action answers a failed `validations` block (stacksjs/stacks#3588). */
  validationResponse?(errors: Record<string, string[]>, request: TReq): Response
  /** What to tell a person whose browser form this action carried out (stacksjs/stacks#3312). */
  notice?: string | ActionNoticeCallback<TReq>
  /** Where a browser form this action carried out goes next (stacksjs/stacks#3312). */
  next?: string | ActionNoticeCallback<TReq>
  model?: unknown
  modelDefinition?: unknown
  name?: string
  responses?: unknown
  responseHeaders?: unknown
  requestHeaders?: unknown
}

export interface StreamOptions {
  /**
   * Preset for common stream shapes. `'sse'` sets
   * `text/event-stream` + no-cache + keep-alive. `'ndjson'` sets
   * `application/x-ndjson`. Falls back to `contentType` (or
   * `application/octet-stream`) when omitted.
   */
  type?: 'sse' | 'ndjson'
  /** Explicit Content-Type, ignored when `type` is set. */
  contentType?: string
  /** Extra headers merged after the preset. Last wins. */
  headers?: HeadersInit
  /** HTTP status, defaults to 200. */
  status?: number
}

export interface ActionRuntimeHost {
  formatResult: (result: unknown, req: EnhancedRequest) => Response
  getAllInputFor: (req: EnhancedRequest) => Record<string, unknown>
  resolveDefaultsPath: (rel: string) => string
  loadModuleResolutionModule: () => Promise<typeof import('@stacksjs/path/module-resolution')>
  setActionSkipsCsrf: (handlerKey: string, skips: boolean) => void
  getAppValidationResponder: () => ValidationResponder | undefined
}

let host: ActionRuntimeHost | undefined

export function configureActionRuntime(nextHost: ActionRuntimeHost): void {
  host = nextHost
}

function getHost(): ActionRuntimeHost {
  if (!host)
    throw new Error('[Router] Action runtime was used before being configured.')

  return host
}

type ActionValidationModule = typeof import('./action-validation')
let cachedActionValidationModule: ActionValidationModule | undefined

function loadActionValidationModule(): ActionValidationModule {
  // eslint-disable-next-line ts/no-require-imports
  return cachedActionValidationModule ??= require('./action-validation') as ActionValidationModule
}

async function fileExists(path: string): Promise<boolean> {
  try {
    const file = Bun.file(path)
    return await file.exists()
  }
  catch {
    return false
  }
}

function assertSafeHandlerPath(handlerPath: string): void {
  if (typeof handlerPath !== 'string' || handlerPath.length === 0) {
    throw new Error(`[Router] Refusing to resolve handler '${String(handlerPath)}': empty or non-string`)
  }

  if (handlerPath.includes('\0')) {
    throw new Error('[Router] Refusing to resolve handler with null byte')
  }

  if (handlerPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(handlerPath)) {
    throw new Error(`[Router] Refusing to resolve absolute handler path '${handlerPath}'`)
  }

  const segments = handlerPath.split(/[/\\]/)
  if (segments.some(s => s === '..')) {
    throw new Error(`[Router] Refusing to resolve handler path '${handlerPath}' (contains '..' segment)`)
  }
}

let _moduleImportCache: Map<string, Promise<Record<string, unknown>>> | undefined

function cachedImport(fullPath: string): Promise<Record<string, unknown>> {
  const cache = _moduleImportCache ??= new Map()
  let p = cache.get(fullPath)

  if (!p) {
    p = import(fullPath) as Promise<Record<string, unknown>>
    cache.set(fullPath, p)
  }

  return p
}

let _resolvedHandlerCache: Map<string, RouteHandlerFn | Promise<RouteHandlerFn>> | undefined

export function resolveStringHandler(handlerPath: string): RouteHandlerFn | Promise<RouteHandlerFn> {
  const cache = _resolvedHandlerCache ??= new Map()
  let resolved = cache.get(handlerPath)

  if (!resolved) {
    resolved = resolveStringHandlerUncached(handlerPath).then((handler) => {
      cache.set(handlerPath, handler)
      return handler
    }, (error) => {
      cache.delete(handlerPath)
      throw error
    })

    cache.set(handlerPath, resolved)
  }

  return resolved
}

export function validationFailureResponse(errors: Record<string, string[]>): Response {
  return response.validationError(errors) as Response
}

function formPageFallbackFromBody(req: Request): string | null {
  // When `Referrer-Policy: no-referrer` (or a privacy extension) strips the
  // `Referer` header, forms may include a hidden `_from` or `_redirect_back`
  // local path. Only accept POSTed form-body values (never query params) and
  // reject cross-site submissions or non-local paths to prevent open redirects.
  const site = req.headers.get('sec-fetch-site')
  if (site && site !== 'same-origin')
    return null

  const formBody = (req as Request & { formBody?: Record<string, unknown> }).formBody
  if (!formBody || typeof formBody !== 'object')
    return null

  const candidate = formBody._from ?? formBody._redirect_back
  if (typeof candidate !== 'string')
    return null

  const trimmed = candidate.trim()
  return isLocalPagePath(trimmed) ? trimmed : null
}

function formPage(req: Request): string | null {
  const referer = req.headers.get('referer')
  if (!referer)
    return formPageFallbackFromBody(req)

  let page: URL

  try {
    page = new URL(referer)
  }
  catch {
    return null
  }

  const site = req.headers.get('sec-fetch-site')

  if (site) {
    if (site !== 'same-origin')
      return null
  }
  else {
    let hostHeader = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim() || req.headers.get('host')

    if (!hostHeader) {
      try {
        hostHeader = new URL(req.url).host
      }
      catch {
        return null
      }
    }

    if (hostHeader !== page.host)
      return null

    const origin = req.headers.get('origin')
    if (origin && origin !== page.origin)
      return null
  }

  const target = `${page.pathname}${page.search}`
  if (!isLocalPagePath(target))
    return null

  return target
}

function isPageFormPost(req: EnhancedRequest): boolean {
  const method = req.method
  if (method === 'GET' || method === 'HEAD' || req._forceJson === true || req._rawBodyContentType === 'application/json')
    return false
  if (isApiRequest(req as unknown as Request))
    return false

  const destination = req.headers.get('sec-fetch-dest')
  return !destination || destination === 'document' || destination === 'iframe' || destination === 'frame'
}

function isLocalPagePath(path: string): boolean {
  if (!path.startsWith('/') || path.startsWith('//') || path.startsWith('/\\'))
    return false
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F\s\\]/.test(path.slice(0, 2)))
    return false

  try {
    return new URL(path, 'http://stacks.invalid').host === 'stacks.invalid'
  }
  catch {
    return false
  }
}

function requestIsSecure(req: EnhancedRequest): boolean {
  const forwardedProto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
  return forwardedProto === 'https' || req.url.startsWith('https:')
}

let formFlashModule: typeof import('@stacksjs/config') | undefined

function requireFormFlash(): typeof import('@stacksjs/config') {
  // eslint-disable-next-line ts/no-require-imports
  return formFlashModule ??= require('@stacksjs/config') as typeof import('@stacksjs/config')
}

function backToPage(req: EnhancedRequest, page: string, told: { errors?: Record<string, string[]>, old?: Record<string, string | string[]>, notice?: string, formError?: string }): Response | null {
  const flash = requireFormFlash()
  const mark = page.indexOf('?')
  const sealed = flash.sealFormFlash({
    path: mark === -1 ? page : page.slice(0, mark),
    errors: told.errors ?? {},
    old: told.old ?? {},
    notice: told.notice,
    formError: told.formError,
    expires: Date.now() + flash.FORM_FLASH_SECONDS * 1000,
  }, (flash.config as { app?: { key?: string } }).app?.key)
  if (!sealed)
    return null

  return new Response(null, {
    status: 303,
    headers: { 'location': page, 'set-cookie': flash.formFlashCookie(sealed, requestIsSecure(req)), 'cache-control': 'no-store' },
  })
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function refusedFormDocument(errors: Record<string, string[]>, status = 422): Response {
  const messages = Object.values(errors).flat().map(message => `<li>${escapeHtml(message)}</li>`).join('')
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>This form could not be submitted</title></head><body style="margin:0;font-family:system-ui,sans-serif;background:#fafafa;color:#171717"><main style="max-width:32rem;margin:15vh auto;padding:0 1.5rem"><h1 style="font-size:1.25rem;margin:0 0 .75rem">This form could not be submitted</h1><ul style="margin:0 0 1rem;padding-left:1.25rem;line-height:1.6">${messages}</ul><p style="margin:0;color:#525252">Go back to the form, correct it and send it again.</p></main></body></html>`
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'SAMEORIGIN',
      'referrer-policy': 'strict-origin-when-cross-origin',
    },
  })
}

export function validationRefusal(req: EnhancedRequest, errors: Record<string, string[]>, responder?: ValidationResponder): Response {
  if (!isPageFormPost(req)) {
    const render = responder ?? req._validationResponse ?? getHost().getAppValidationResponder()
    return render ? render(errors, req as unknown as StacksRequest) : validationFailureResponse(errors)
  }

  const page = formPage(req as unknown as Request)
  if (!page)
    return refusedFormDocument(errors)

  return backToPage(req, page, { errors, old: postedInput(req) }) ?? refusedFormDocument(errors)
}

function postedInput(req: EnhancedRequest): Record<string, string | string[]> {
  try {
    return requireFormFlash().flashableInput(getHost().getAllInputFor(req))
  }
  catch {
    return {}
  }
}

function refusedByAction(req: EnhancedRequest, refusal: FormRefusal): Response {
  const errors = { [refusal.field ?? '']: [refusal.message] }
  const page = formPage(req as unknown as Request)
  if (!page)
    return refusedFormDocument(errors, refusal.status)

  const told = refusal.field
    ? { errors: { [refusal.field]: [refusal.message] } }
    : { formError: refusal.message }
  return backToPage(req, page, { ...told, old: postedInput(req) }) ?? refusedFormDocument(errors, refusal.status)
}

function hookAnswer(answer: Response, req: EnhancedRequest): Response {
  const refusal = formRefusalOf(answer)
  return refusal && isPageFormPost(req) ? refusedByAction(req, refusal) : answer
}

export function maybeRefuseMiddlewareForm(error: unknown, req: EnhancedRequest): Response | undefined {
  const refusal = formRefusalOf(error)
  if (!refusal || !isPageFormPost(req))
    return undefined

  const response = refusedByAction(req, refusal)
  const extraHeaders = (error as { headers?: Record<string, string> } | null)?.headers

  if (extraHeaders && typeof extraHeaders === 'object') {
    for (const [name, value] of Object.entries(extraHeaders)) {
      if (value && !response.headers.has(name) && name.toLowerCase() !== 'content-type')
        response.headers.set(name, value)
    }
  }

  return response
}

function answeredWithData(result: unknown): boolean {
  if (!(result instanceof Response))
    return !(result instanceof ReadableStream)
  if (result.status < 200 || result.status > 299 || result.headers.has('content-disposition'))
    return false

  return result.status === 204 || JSON_CONTENT_TYPE.test(result.headers.get('content-type') ?? '')
}

function noticeDocument(notice: string): Response {
  const text = escapeHtml(notice)
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${text}</title></head><body style="margin:0;font-family:system-ui,sans-serif;background:#fafafa;color:#171717"><main style="max-width:32rem;margin:15vh auto;padding:0 1.5rem"><p role="status" style="font-size:1.25rem;margin:0">${text}</p></main></body></html>`
  return new Response(html, {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'SAMEORIGIN',
      'referrer-policy': 'strict-origin-when-cross-origin',
    },
  })
}

function refusalAsProblemDetails(refusal: FormRefusal, req: EnhancedRequest): Response {
  let instance: string | undefined

  try {
    instance = new URL(req.url).pathname
  }
  catch {
    instance = undefined
  }

  const problem = problemDetailsBody({
    status: refusal.status,
    code: refusal.field ? 'validation_failed' : 'request_refused',
    title: refusal.status === 422 ? 'Unprocessable Entity' : 'Request Refused',
    detail: refusal.message,
    instance,
    requestId: typeof req._requestId === 'string' ? req._requestId : undefined,
    ...(refusal.field ? { errors: { [refusal.field]: [refusal.message] } } : {}),
  })
  return new Response(JSON.stringify(problem), {
    status: problem.status,
    headers: {
      'Content-Type': 'application/problem+json; charset=utf-8',
      'Cache-Control': 'private, no-store',
    },
  })
}

function actionAnswer(result: unknown, req: EnhancedRequest, action: RouterAction): Response {
  const { formatResult } = getHost()
  const refusal = formRefusalOf(result)

  if (!isPageFormPost(req)) {
    if (refusal && wantsProblemJson(req.headers))
      return refusalAsProblemDetails(refusal, req)

    return formatResult(result, req)
  }

  if (refusal)
    return refusedByAction(req, refusal)
  if (!answeredWithData(result))
    return formatResult(result, req)

  const stacksReq = req as unknown as StacksRequest
  const declared = typeof action.notice === 'function' ? action.notice(result, stacksReq) : action.notice
  const notice = typeof declared === 'string' ? declared.trim() : ''
  const onward = typeof action.next === 'function' ? action.next(result, stacksReq) : action.next
  const page = (typeof onward === 'string' && isLocalPagePath(onward) ? onward : null) ?? formPage(req as unknown as Request)
  if (!page)
    return notice ? noticeDocument(notice) : formatResult(result, req)
  if (!notice)
    return new Response(null, { status: 303, headers: { 'location': page, 'cache-control': 'no-store' } })

  return backToPage(req, page, { notice }) ?? noticeDocument(notice)
}

export function precognitionRequest(req: EnhancedRequest, knownHeader?: string | null): { only: string[] } | null {
  const header = knownHeader === undefined ? req.headers?.get?.('Precognition') : knownHeader
  const viaHeader = typeof header === 'string' && header.toLowerCase() === 'true'

  let viaQuery = false

  try {
    if (!viaHeader && req.url.includes('?'))
      viaQuery = new URL(req.url).searchParams.get('_validate') === '1'
  }
  catch {
    viaQuery = false
  }

  if (!viaHeader && !viaQuery)
    return null

  const only = (req.headers?.get?.('Precognition-Validate-Only') ?? '')
    .split(',')
    .map(field => field.trim())
    .filter(Boolean)

  return { only }
}

export function precognitionSuccess(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      'Precognition': 'true',
      'Precognition-Success': 'true',
      'Vary': 'Precognition, Precognition-Validate-Only',
    },
  })
}

let registeredActionResolver: ReturnType<typeof import('@stacksjs/path/module-resolution').loadRegisteredActionResolver> | undefined

export function clearActionResolutionCaches(): void {
  registeredActionResolver = undefined
}

function isInsideAppActions(file: string): boolean {
  const local = relative(appPath('Actions'), file)
  return Boolean(local) && local !== '..' && !local.startsWith(`..${sep}`) && !isAbsolute(local)
}

const staleRegistryWarned = new Set<string>()

function warnStaleActionRegistry(name: string, registered: string, appFile: string): void {
  if (staleRegistryWarned.has(name))
    return

  staleRegistryWarned.add(name)
  log.warn(`[router] The action registry maps ${name} to ${registered}, but the app has ${appFile}; using the app's. The registry is stale: run \`./buddy generate:auto-imports\` and commit storage/framework/auto-imports if you track it.`)
}

function appActionModulePath(sourcePath: string): string {
  if (!sourcePath.endsWith('.ts') || lstatSync(sourcePath, { throwIfNoEntry: false }))
    return sourcePath

  const local = relative(appPath('Actions'), sourcePath)
  if (!local || local === '..' || local.startsWith(`..${sep}`) || isAbsolute(local))
    return sourcePath

  const emitted = `${sourcePath.slice(0, -3)}.js`
  return statSync(emitted, { throwIfNoEntry: false })?.isFile() ? emitted : sourcePath
}

const providedActions = new Map<string, () => Promise<{ default?: unknown }>>()

export function provideActions(loaders: Record<string, () => Promise<{ default?: unknown }>>): void {
  for (const [name, load] of Object.entries(loaders))
    providedActions.set(name.endsWith('.ts') ? name.slice(0, -3) : name, load)
}

export async function resolveActionHandler(handlerPath: string): Promise<(request: RequestInstance) => Response | Promise<Response>> {
  if (typeof handlerPath !== 'string' || !/^Actions\/[\w/-]+(?:\.ts)?$/.test(handlerPath) || handlerPath.includes('Controller'))
    throw new Error(`[Router] '${String(handlerPath)}' does not name an action. An action is named by its path under app/, as in 'Actions/Orders/ShipOrderAction'.`)

  const handler = await resolveStringHandler(handlerPath)
  return request => handler(request as unknown as EnhancedRequest)
}

const namedActions = new Map<string, RouterAction>()

export async function resolveActionValidations(handlerPath: string): Promise<ActionValidations | undefined> {
  await resolveActionHandler(handlerPath)
  return namedActions.get(handlerPath)?.validations
}

async function resolveStringHandlerUncached(handlerPath: string): Promise<RouteHandlerFn> {
  assertSafeHandlerPath(handlerPath)
  let modulePath = handlerPath
  modulePath = modulePath.endsWith('.ts') ? modulePath.slice(0, -3) : modulePath

  const provided = providedActions.get(modulePath)

  if (provided) {
    const action = (await provided()).default as RouterAction | undefined
    if (!action || typeof action.handle !== 'function')
      throw new Error(`Action '${handlerPath}' has no default export with a handle() method`)

    namedActions.set(handlerPath, action)
    return wrapAction(action, handlerPath)
  }

  const runtimeHost = getHost()

  if (modulePath.includes('Controller')) {
    const [controllerPath, methodName = 'index'] = modulePath.split('@')
    const userPath = appPath(`${controllerPath}.ts`)
    const defaultPath = runtimeHost.resolveDefaultsPath(`app/${controllerPath}.ts`)
    const fullPath = await fileExists(userPath) ? userPath : defaultPath

    try {
      const controller = await cachedImport(fullPath)
      if (!controller.default || typeof controller.default !== 'function') {
        throw new Error(`Controller ${controllerPath} does not export a default class`)
      }

      const ControllerCtor = controller.default as new () => Record<string, (req: EnhancedRequest) => unknown>
      const instance = new ControllerCtor()
      const method = instance[methodName]
      if (typeof method !== 'function') {
        throw new Error(`Method ${methodName} not found in controller ${controllerPath}`)
      }

      return async (req: EnhancedRequest) => {
        const result = await method.call(instance, req)
        return runtimeHost.formatResult(result, req)
      }
    }
    catch (error) {
      log.error(`[Router] Failed to load controller '${fullPath}':`, error)
      throw error
    }
  }

  let fullPath: string

  if (modulePath.includes('storage/framework/orm')) {
    fullPath = modulePath
  }
  else if (modulePath.includes('OrmAction')) {
    fullPath = storagePath(`framework/actions/src/${modulePath}.ts`)
  }
  else if (modulePath.includes('Actions')) {
    const resolveRegisteredAction = await (registeredActionResolver ??= runtimeHost.loadModuleResolutionModule().then(({ loadRegisteredActionResolver }) => loadRegisteredActionResolver(storagePath('framework/auto-imports'))))
    const registered = resolveRegisteredAction(modulePath)
    const userPath = appActionModulePath(projectPath(`app/${modulePath}.ts`))

    if (registered && !isInsideAppActions(registered) && await fileExists(userPath)) {
      warnStaleActionRegistry(modulePath, registered, userPath)
      fullPath = userPath
    }
    else if (registered) {
      fullPath = appActionModulePath(registered)
    }
    else {
      const defaultPath = runtimeHost.resolveDefaultsPath(`app/${modulePath}.ts`)
      fullPath = await fileExists(userPath) ? userPath : defaultPath
    }
  }
  else {
    const userPath = appPath(`${modulePath}.ts`)
    const defaultPath = runtimeHost.resolveDefaultsPath(`app/${modulePath}.ts`)
    fullPath = await fileExists(userPath) ? userPath : defaultPath
  }

  try {
    const actionModule = await cachedImport(fullPath)
    const action = actionModule.default as RouterAction | undefined

    if (!action) {
      throw new Error(`Action '${handlerPath}' has no default export`)
    }

    if (typeof action.handle !== 'function') {
      log.error(`[Router] Action '${handlerPath}' structure:`, Object.keys(action))
      throw new Error(`Action '${handlerPath}' has no handle() method. Got: ${typeof action.handle}`)
    }

    namedActions.set(handlerPath, action)
    return wrapAction(action, handlerPath)
  }
  catch (importError) {
    log.error(`[Router] Failed to import action '${fullPath}':`, importError)
    throw importError
  }
}

export function wrapAction(action: RouterAction, handlerKey: string): RouteHandlerFn {
  const actionSkipsCsrf = action.skipCsrf === true || action.csrf === false
  getHost().setActionSkipsCsrf(handlerKey, actionSkipsCsrf)

  const actionForcesJson = action.apiResponse === true

  if (typeof action.next === 'string' && !isLocalPagePath(action.next))
    throw new Error(`Action '${action.name ?? handlerKey}' declares next: '${action.next}', which is not a path of this application. Write a path that starts with one '/'.`)

  const validationMod = (action.validations || action.modelDefinition || action.model)
    ? loadActionValidationModule()
    : undefined
  const resolveModelValidationRules = (): ActionValidations | undefined => {
    if (action.validations)
      return action.validations

    const rawTarget = action.modelDefinition ?? action.model
    const modelDef = typeof rawTarget === 'string'
      ? (globalThis as Record<string, unknown>)[rawTarget]
      : rawTarget
    if (!modelDef || typeof modelDef !== 'object')
      return undefined

    return validationMod?.modelValidationRules(modelDef as Parameters<typeof validationMod.modelValidationRules>[0])
  }
  let requestValidationRules = resolveModelValidationRules()
  const needsLazyModelValidation = !requestValidationRules && !action.validations && !action.modelDefinition && typeof action.model === 'string'
  const actionValidationEntries: CompiledActionValidationEntries | undefined = action.validations
    ? validationMod!.compileActionValidationEntries(action.validations)
    : undefined
  const hasCustomValidators = actionValidationEntries?.hasCustomValidators === true
  const asyncValidationEntries: ActionValidationEntry[] = actionValidationEntries?.filter(
    ([, validation]) => typeof (validationMod!.entryRule(validation) as { validateAsync?: unknown } | undefined)?.validateAsync === 'function',
  ) ?? []
  const routeSeparator = handlerKey.indexOf(':')
  const actionMayHaveRouteParams = routeSeparator === -1
    || handlerKey.indexOf('{', routeSeparator + 1) !== -1

  const prepareRequest = (req: EnhancedRequest): Response | { precognitionAsyncOnly: string[] } | { precognitionCustomOnly: string[] } | undefined => {
    const precognitionHeader = req.headers.get('Precognition')
    const requestHasQuery = req.url.includes('?')
    const precognition = precognitionHeader === null && !requestHasQuery
      ? null
      : precognitionRequest(req, precognitionHeader)

    if (precognition) {
      if (!action.validations)
        return precognitionSuccess()

      if (hasCustomValidators)
        return { precognitionCustomOnly: precognition.only }

      const rules = precognition.only.length > 0
        ? Object.fromEntries(
            Object.entries(action.validations).filter(([field]) => precognition.only.includes(field)),
          )
        : action.validations

      const precognitionResult = (validationMod ?? loadActionValidationModule()).validateActionInputSync(
        req,
        rules,
        rules === action.validations ? actionValidationEntries : undefined,
        actionMayHaveRouteParams,
        true,
        requestHasQuery,
      )
      if (!precognitionResult.valid)
        return validationFailureResponse(precognitionResult.errors)
      if (asyncValidationEntries.length > 0)
        return { precognitionAsyncOnly: precognition.only }

      return precognitionSuccess()
    }

    if (action.validations && !hasCustomValidators) {
      const validationResult = validationMod!.validateActionInputSync(req, action.validations, actionValidationEntries, actionMayHaveRouteParams, true, requestHasQuery)
      if (!validationResult.valid)
        return validationRefusal(req, validationResult.errors, action.validationResponse)
    }
  }

  // Unhandled action exceptions propagate to the router's `createHandlerErrorResponse`
  // boundary so they are logged and reported once (through `Exceptions`) rather than
  // being double-logged here and again in `stacks-router.ts`.

  const runAsyncValidations = async (
    req: EnhancedRequest,
    options?: { onlyFields?: string[], precognition?: boolean },
  ): Promise<Response | undefined> => {
    const valMod = validationMod ?? loadActionValidationModule()
    const entries = options?.onlyFields && options.onlyFields.length > 0
      ? asyncValidationEntries.filter(([field]) => options.onlyFields!.includes(field))
      : asyncValidationEntries
    if (entries.length === 0)
      return options?.precognition ? precognitionSuccess() : undefined

    const input = valMod.getRequestInput(req, entries, actionMayHaveRouteParams, req.url.includes('?'))
    let errors: Record<string, string[]> | undefined

    for (const entry of entries) {
      const [field, validation] = entry
      const rule = valMod.entryRule(validation) as unknown as { validateAsync: (value: unknown, column?: string) => Promise<{ valid: boolean, errors?: Array<{ message: string }> }> }
      const message = valMod.entryMessage(validation)
      let result: { valid: boolean, errors?: Array<{ message: string }> }

      try {
        result = await rule.validateAsync(input[field], valMod.columnForField(field))
      }
      catch (err) {
        const status = (err as { status?: unknown, statusCode?: unknown } | null)?.status
          ?? (err as { statusCode?: unknown } | null)?.statusCode
        const isValidationThrow = status === 422 || (err instanceof Error && err.name === 'ValidationError')
        if (!isValidationThrow)
          throw err

        result = { valid: false, errors: [{ message: err instanceof Error && err.message ? err.message : `${field} validation failed` }] }
      }

      if (result.valid) continue

      const { decorate } = entry[2] ??= valMod.createValidationFieldLabel(field)
      const messages = typeof message === 'string'
        ? [message]
        : (result.errors ?? [{ message: 'is invalid' }]).map(error => decorate(error.message))
      ;(errors ??= Object.create(null))[field] = messages
    }

    if (options?.precognition)
      return errors ? validationFailureResponse(errors) : precognitionSuccess()

    return errors ? validationRefusal(req, errors, action.validationResponse) : undefined
  }

  const runCustomValidations = async (
    req: EnhancedRequest,
    options?: { onlyFields?: string[], precognition?: boolean },
  ): Promise<Response | undefined> => {
    const valMod = validationMod ?? loadActionValidationModule()
    const result = await valMod.validateActionInputWithCustomValidators(req, action.validations!, {
      onlyFields: options?.onlyFields,
      mayHaveRouteParams: actionMayHaveRouteParams,
      requestHasQuery: req.url.includes('?'),
    })
    if (options?.precognition)
      return result.valid ? precognitionSuccess() : validationFailureResponse(result.errors)

    return result.valid ? undefined : validationRefusal(req, result.errors, action.validationResponse)
  }

  if (typeof action.authorize !== 'function' && typeof action.before !== 'function' && !hasCustomValidators && asyncValidationEntries.length === 0) {
    return (req: EnhancedRequest) => {
      if (actionSkipsCsrf)
        req._skipCsrf = true
      if (actionForcesJson)
        req._forceJson = true
      if (needsLazyModelValidation && !requestValidationRules)
        requestValidationRules = resolveModelValidationRules()
      req._requestValidationRules = requestValidationRules

      const earlyResponse = prepareRequest(req)
      if (earlyResponse instanceof Response)
        return earlyResponse

      const result = action.handle(req as unknown as StacksRequest)
      return result instanceof Promise
        ? result.then(value => actionAnswer(value, req, action))
        : actionAnswer(result, req, action)
    }
  }

  return async (req: EnhancedRequest) => {
    if (actionSkipsCsrf) {
      req._skipCsrf = true
    }

    if (actionForcesJson) {
      req._forceJson = true
    }

    if (needsLazyModelValidation && !requestValidationRules)
      requestValidationRules = resolveModelValidationRules()
    req._requestValidationRules = requestValidationRules
    const earlyResponse = prepareRequest(req)
    if (earlyResponse instanceof Response)
      return earlyResponse
    if (earlyResponse && 'precognitionCustomOnly' in earlyResponse)
      return (await runCustomValidations(req, { onlyFields: earlyResponse.precognitionCustomOnly, precognition: true }))!
    if (earlyResponse && 'precognitionAsyncOnly' in earlyResponse)
      return (await runAsyncValidations(req, { onlyFields: earlyResponse.precognitionAsyncOnly, precognition: true }))!

    if (hasCustomValidators) {
      const refusal = await runCustomValidations(req)
      if (refusal)
        return refusal
    }
    else if (asyncValidationEntries.length > 0) {
      const refusal = await runAsyncValidations(req)
      if (refusal)
        return refusal
    }

    if (typeof action.authorize === 'function') {
      const pendingAuth = action.authorize(req as unknown as StacksRequest)
      const auth = pendingAuth !== null && (typeof pendingAuth === 'object' || typeof pendingAuth === 'function')
        ? await pendingAuth
        : pendingAuth
      if (auth instanceof Response) return hookAnswer(auth, req)

      if (auth === false) {
        if (isPageFormPost(req))
          return refusedByAction(req, { message: 'You are not allowed to perform this action.', status: 403 })

        const { createMiddlewareErrorResponse } = await import('./error-handler')
        const forbidden = Object.assign(new Error('Forbidden'), { name: 'Forbidden', status: 403 })
        return await createMiddlewareErrorResponse(forbidden, req)
      }
    }

    if (typeof action.before === 'function') {
      const pendingBefore = action.before(req as unknown as StacksRequest)
      const pre = pendingBefore !== null && (typeof pendingBefore === 'object' || typeof pendingBefore === 'function')
        ? await pendingBefore
        : pendingBefore
      if (pre instanceof Response) return hookAnswer(pre, req)
    }

    const pendingResult = action.handle(req as unknown as StacksRequest)
    const result = pendingResult instanceof Promise ? await pendingResult : pendingResult
    return actionAnswer(result, req, action)
  }
}

function iterableToStream(source: AsyncIterable<string | Uint8Array>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  let iterator: AsyncIterator<string | Uint8Array> | undefined
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      iterator ??= source[Symbol.asyncIterator]()

      try {
        const { value, done } = await iterator.next()
        if (done)
          controller.close()
        else
          controller.enqueue(typeof value === 'string' ? encoder.encode(value) : value)
      }
      catch (err) {
        controller.error(err)
      }
    },
    async cancel(reason) {
      await iterator?.return?.(reason)
    },
  }, { highWaterMark: 1 })
}

export function stream(
  source: ReadableStream | AsyncIterable<string | Uint8Array>,
  options: StreamOptions = {},
): Response {
  const baseHeaders: Record<string, string> = {}

  if (options.type === 'sse') {
    baseHeaders['Content-Type'] = 'text/event-stream; charset=utf-8'
    baseHeaders['Cache-Control'] = 'no-cache'
    baseHeaders['Connection'] = 'keep-alive'
  }
  else if (options.type === 'ndjson') {
    baseHeaders['Content-Type'] = 'application/x-ndjson; charset=utf-8'
  }
  else {
    baseHeaders['Content-Type'] = options.contentType ?? 'application/octet-stream'
  }

  const body: ReadableStream = source instanceof ReadableStream
    ? source
    : iterableToStream(source)

  const merged = new Headers(baseHeaders)

  if (options.headers) {
    const extra = new Headers(options.headers)
    extra.forEach((value, key) => merged.set(key, value))
  }

  return new Response(body, { status: options.status ?? 200, headers: merged })
}

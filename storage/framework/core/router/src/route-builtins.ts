/**
 * Optional built-in route mount helpers (`health`, `imageTransform`, `tus`,
 * `ohDearHealth`).
 *
 * Extracted from `stacks-router.ts` and loaded lazily when an app mounts one
 * of these endpoints so minimal API servers never pay to parse them at startup.
 */

import type { EnhancedRequest, Router } from '@stacksjs/bun-router/runtime'
import process from 'node:process'
import { log } from '@stacksjs/logging/runtime'
import { createJsonSecurityHeaders } from './security-headers'
import type { HealthRouteOptions, ImageTransformRouteOptions, OhDearHealthRouteOptions, TusRouteOptions } from './stacks-router'

let signedStorageModule: typeof import('@stacksjs/storage') | undefined

/** Whether a response of this type can run script when a browser renders it. */
function isActiveContentType(contentType: string): boolean {
  const type = contentType.split(';')[0]!.trim().toLowerCase()
  return type === 'text/html'
    || type === 'application/xhtml+xml'
    || type === 'image/svg+xml'
    || type === 'text/xml'
    || type === 'application/xml'
    || type.endsWith('+xml')
    || type === 'text/javascript'
    || type === 'application/javascript'
    || type === 'application/ecmascript'
}

/** `attachment`, naming the file as stored (RFC 6266, with a UTF-8 form). */
function attachmentDisposition(path: string): string {
  const name = path.split('/').pop() || 'download'
  const ascii = name.replace(/[^\x20-\x7E]|["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

export interface HealthMountContext {
  bunRouter: Router
  hasGetRoute: (p: string) => boolean
  onRegisterDefaultUp: () => void
  getUserUpHandler: () => ((req: EnhancedRequest) => Response | Promise<Response>) | null
  createFastUpResponse: () => Response
  isExposeRoutesAuthorized: (req: Request) => boolean
  listRegisteredRoutes: () => unknown
}

/**
 * A health answer: never cached, and with the security headers every action's
 * JSON carries (stacksjs/stacks#3724). A plain `Response.json` skipped them.
 */
function healthJson(body: unknown, status = 200): Response {
  const headers = createJsonSecurityHeaders()
  headers.set('Cache-Control', 'no-store')
  return new Response(JSON.stringify(body), { status, headers })
}

export function mountHealthRoutes(ctx: HealthMountContext, options?: HealthRouteOptions): void {
  const { bunRouter, hasGetRoute } = ctx

  const ready = async () => {
    const { checkReadiness, healthReportStatusCode } = await import('./health')
    const report = await checkReadiness()
    const extra = typeof options?.extra === 'function' ? await options.extra() : options?.extra
    const body = {
      ...(options?.app ? { app: options.app } : {}),
      ...report,
      ...(extra ?? {}),
    }
    return healthJson(body, healthReportStatusCode(report))
  }

  if (!hasGetRoute('/api/health/live')) {
    bunRouter.get('/api/health/live', async () => {
      const { livenessReport } = await import('./health')
      const report = livenessReport()
      return healthJson(options?.app ? { app: options.app, ...report } : report)
    })
  }

  if (!hasGetRoute('/api/health/ready'))
    bunRouter.get('/api/health/ready', ready)
  if (!hasGetRoute('/api/health'))
    bunRouter.get('/api/health', ready)

  if (options?.aliasPaths) {
    for (const aliasPath of options.aliasPaths) {
      if (aliasPath && !hasGetRoute(aliasPath))
        bunRouter.get(aliasPath, ready)
    }
  }

  if (!hasGetRoute('/up')) {
    ctx.onRegisterDefaultUp()
    bunRouter.get('/up', (req: EnhancedRequest) => {
      const userUp = ctx.getUserUpHandler()
      if (userUp)
        return userUp(req)

      return ctx.createFastUpResponse()
    })
  }

  if (!hasGetRoute('/__routes')) {
    bunRouter.get('/__routes', (req: Request) => {
      if (!ctx.isExposeRoutesAuthorized(req)) return Response.json({ error: 'disabled' }, { status: 404 })

      return Response.json(ctx.listRegisteredRoutes())
    })
  }

  if (!hasGetRoute('/__storage/{path}')) {
    bunRouter.get('/__storage/{path}', async (req: Request) => {
      const url = new URL(req.url)
      const token = url.searchParams.get('token')
      // Route params can already be decoded by native dispatch. Decode the URL
      // exactly once so literal percent escapes remain part of the signed name.
      let rawPath: string

      try {
        rawPath = decodeURIComponent(url.pathname.replace(/^\/__storage\//, ''))
      }
      catch {
        return new Response('Bad Request', { status: 400 })
      }

      if (!token || typeof rawPath !== 'string' || rawPath.length === 0)
        return new Response('Forbidden', { status: 403 })

      const { verifySignedStorageToken, Storage } = signedStorageModule ??= await import('@stacksjs/storage')
      const v = verifySignedStorageToken(token, rawPath)
      if (!v.valid)
        return new Response('Forbidden', { status: 403 })

      try {
        let adapter: ReturnType<typeof Storage.disk>

        if (v.claims?.disk) {
          try {
            adapter = Storage.disk(v.claims.disk)
          }
          catch {
            return new Response('Not Found', { status: 404 })
          }
        }
        else {
          adapter = Storage.disk()
        }

        const exists = await adapter.fileExists(rawPath)
        if (!exists) return new Response('Not Found', { status: 404 })

        const buf = await adapter.readToBuffer(rawPath)
        const mime = await adapter.mimeType(rawPath).catch(() => 'application/octet-stream')
        const headers: Record<string, string> = {
          'Content-Type': mime,
          'Cache-Control': 'private, max-age=60',
          'X-Content-Type-Options': 'nosniff',
        }

        if (isActiveContentType(mime)) {
          headers['Content-Disposition'] = attachmentDisposition(rawPath)
          headers['Content-Security-Policy'] = 'sandbox'
        }

        return new Response(buf as unknown as Blob, { status: 200, headers })
      }
      catch (err) {
        log.error('[storage] signed-url fetch failed:', err)
        return new Response('Internal Error', { status: 500 })
      }
    })
  }

  if (!hasGetRoute('/__openapi.json')) {
    bunRouter.get('/__openapi.json', async (req: Request) => {
      if (!ctx.isExposeRoutesAuthorized(req)) return Response.json({ error: 'disabled' }, { status: 404 })

      try {
        const { generateOpenApi } = await import('@stacksjs/api')
        const spec = await (generateOpenApi as (o: { write: boolean, portable: boolean }) => Promise<unknown>)({
          write: false,
          portable: false,
        })
        return Response.json(spec)
      }
      catch (err) {
        return Response.json(
          { error: 'OpenAPI generation failed', message: err instanceof Error ? err.message : String(err) },
          { status: 500 },
        )
      }
    })
  }

  if (!hasGetRoute('/docs/api')) {
    bunRouter.get('/docs/api', async (req: Request) => {
      if (!ctx.isExposeRoutesAuthorized(req)) return Response.json({ error: 'disabled' }, { status: 404 })

      try {
        const { createApiDocsResponse } = await import('@stacksjs/api')
        return createApiDocsResponse({ specUrl: '/__openapi.json' })
      }
      catch (err) {
        return Response.json(
          { error: 'API docs rendering failed', message: err instanceof Error ? err.message : String(err) },
          { status: 500 },
        )
      }
    })
  }
}

export function mountImageTransformRoutes(
  bunRouter: Router,
  normalizedPrefix: string,
  options: ImageTransformRouteOptions = {},
): void {
  let cachedHandler: ((request: Request) => Promise<Response>) | undefined

  const handleImageRequest = async (req: Request): Promise<Response> => {
    if (!cachedHandler) {
      const secret = options.secret ?? process.env.IMAGE_SIGNING_SECRET ?? process.env.IMAGE_TRANSFORM_SECRET ?? process.env.APP_KEY ?? ''
      if (!secret)
        return new Response('Image transform signing secret is not configured', { status: 503 })

      const imageSpec = '@stacksjs/image'
      const imageMod = await import(imageSpec) as {
        createImageTransformHandler: (opts: Record<string, unknown>) => (request: Request) => Promise<Response>
      }

      const resolveSource = options.resolveSource ?? (async (safePath: string) => {
        const { Storage } = signedStorageModule ??= await import('@stacksjs/storage')
        const adapter = options.disk ? Storage.disk(options.disk) : Storage.disk()
        if (!await adapter.fileExists(safePath))
          return null

        const buf = await adapter.readToBuffer(safePath)
        return new Uint8Array(buf)
      })

      cachedHandler = imageMod.createImageTransformHandler({
        secret,
        prefix: normalizedPrefix,
        resolveSource,
        ...(options.transform ? { transform: options.transform } : {}),
        ...(options.cacheControl !== undefined ? { cacheControl: options.cacheControl } : {}),
        ...(options.maxWidth !== undefined ? { maxWidth: options.maxWidth } : {}),
        ...(options.maxHeight !== undefined ? { maxHeight: options.maxHeight } : {}),
        ...(options.now ? { now: options.now } : {}),
      })
    }

    return await cachedHandler(req)
  }

  bunRouter.get(`${normalizedPrefix}/*`, handleImageRequest)
  bunRouter.head(`${normalizedPrefix}/*`, handleImageRequest)
}

export function mountTusRoutes(
  bunRouter: Router,
  normalizedPrefix: string,
  options: TusRouteOptions = {},
): void {
  let cachedHandler: ((request: Request) => Promise<Response>) | undefined

  const handleTusRequest = async (req: Request): Promise<Response> => {
    if (!cachedHandler) {
      const storageSpec = '@stacksjs/storage'
      const storageMod = await import(storageSpec) as {
        createTusHandler: (opts?: Record<string, unknown>) => (request: Request) => Promise<Response>
      }
      cachedHandler = storageMod.createTusHandler({
        ...options,
        pathPrefix: options.pathPrefix ?? normalizedPrefix,
      })
    }

    return await cachedHandler(req)
  }

  bunRouter.options(normalizedPrefix, handleTusRequest)
  bunRouter.post(normalizedPrefix, handleTusRequest)
  bunRouter.options(`${normalizedPrefix}/{id}`, handleTusRequest)
  bunRouter.get(`${normalizedPrefix}/{id}`, handleTusRequest)
  bunRouter.patch(`${normalizedPrefix}/{id}`, handleTusRequest)
  bunRouter.delete(`${normalizedPrefix}/{id}`, handleTusRequest)
}

export function mountOhDearHealthRoute(
  bunRouter: Router,
  normalizedPath: string,
  options: OhDearHealthRouteOptions = {},
): void {
  const handleOhDearRequest = async (req: Request): Promise<Response> => {
    const healthSpec = '@stacksjs/health'
    const healthMod = await import(healthSpec) as {
      Health: { run: (opts?: Record<string, unknown>) => Promise<unknown> }
      createOhDearHealthResponse: (report: unknown, opts?: { secret?: string, request?: Request }) => Response
    }
    const registry = options.registry ?? healthMod.Health
    const report = await registry.run(options.runOptions)
    const secret = options.secret ?? process.env.OHDEAR_HEALTH_CHECK_SECRET
    return healthMod.createOhDearHealthResponse(report, {
      ...(secret ? { secret } : {}),
      request: req,
    })
  }

  bunRouter.get(normalizedPath, handleOhDearRequest)
}

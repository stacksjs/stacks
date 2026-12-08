import { existsSync } from 'node:fs'
import { projectPath } from '@stacksjs/path'

/**
 * Resolve the default CSRF middleware for both framework checkouts and apps
 * consuming the published defaults package.
 */
export function resolveCsrfMiddlewarePath(): string {
  const relativePath = 'app/Middleware/Csrf.ts'
  const vendoredPath = projectPath(`storage/framework/defaults/${relativePath}`)
  if (existsSync(vendoredPath))
    return vendoredPath

  try {
    const packageJson = Bun.resolveSync('@stacksjs/defaults/package.json', process.cwd())
    return `${packageJson.slice(0, packageJson.lastIndexOf('/'))}/${relativePath}`
  }
  catch {
    return vendoredPath
  }
}

/**
 * Seed the API's double-submit CSRF cookie on an STX page response.
 */
export async function seedCsrfPageResponse(
  request: Request,
  response: Response,
): Promise<Response | undefined> {
  const method = request.method.toUpperCase()
  if (method !== 'GET' && method !== 'HEAD')
    return

  const contentType = response.headers.get('content-type') || ''
  if (!contentType.toLowerCase().includes('text/html'))
    return

  try {
    const { seedCsrfCookieIfMissing } = await import(resolveCsrfMiddlewarePath())
    const forceRefresh = request.headers.get('x-stacks-csrf-refresh') === '1'
    const minted = (request as { _stxContext?: { csrf?: string } })._stxContext?.csrf
    if (forceRefresh) {
      const headers = new Headers(request.headers)
      headers.delete('cookie')
      const stripped = new Request(request.url, { method: request.method, headers })
      return seedCsrfCookieIfMissing(stripped, response, minted)
    }
    return seedCsrfCookieIfMissing(request, response, minted)
  }
  catch {
    // Keep the page available while the API remains fail-closed.
  }
}

/**
 * Apply the application's canonical CSRF validator to a direct development
 * handler that intentionally does not pass through the Stacks router.
 *
 * Strips any `Authorization` header before validation so an unverified
 * `Bearer` header can never bypass double-submit CSRF on local dev routes.
 */
export async function validateDevCsrfRequest(request: Request): Promise<void> {
  const { validateCsrfRequest } = await import(resolveCsrfMiddlewarePath())
  if (request.headers.has('authorization')) {
    const headers = new Headers(request.headers)
    headers.delete('authorization')
    await validateCsrfRequest(new Request(request.url, { method: request.method, headers }))
    return
  }
  await validateCsrfRequest(request)
}

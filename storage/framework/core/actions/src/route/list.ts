/**
 * route:list — print every registered HTTP route in the project.
 *
 * Loads user routes (app/Routes.ts → routes/*.ts) plus framework defaults,
 * then reads `listRegisteredRoutes()` (falling back to `route.routes` for
 * internal bun-router endpoints) so every route shows its real Action handler,
 * route name, middleware, and rate limit.
 */

import process from 'node:process'
import { bold, cyan, dim, formatTable, green, italic, log, yellow } from '@stacksjs/cli'
import { listRegisteredRoutes, route } from '@stacksjs/router'

export interface RouteRow {
  method: string
  uri: string
  handler: string
  name: string
  middleware: string
}

export interface RouteListFilters {
  method?: string
  path?: string
  name?: string
  json?: boolean
}

const METHOD_ORDER = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']

function formatHandler(handler: unknown, action?: { name?: string }): string {
  if (typeof handler === 'string' && handler.trim())
    return handler.trim()
  if (action && typeof action.name === 'string' && action.name.trim())
    return action.name.trim()
  if (typeof handler === 'function')
    return handler.name ? `[fn ${handler.name}]` : '[fn]'

  return '[fn]'
}

function formatRateLimit(rateLimit?: { max?: number, windowMs?: number }): string | null {
  if (!rateLimit || typeof rateLimit.max !== 'number')
    return null

  const ms = typeof rateLimit.windowMs === 'number' ? rateLimit.windowMs : 60_000
  if (ms % 3_600_000 === 0)
    return `throttle:${rateLimit.max}/${ms / 3_600_000}h`
  if (ms % 60_000 === 0)
    return `throttle:${rateLimit.max}/${ms / 60_000}m`

  return `throttle:${rateLimit.max}/${Math.round(ms / 1000)}s`
}

function colorMethod(method: string): string {
  if (method === 'GET' || method === 'HEAD') return green(method)
  if (method === 'POST') return cyan(method)
  if (method === 'PUT' || method === 'PATCH') return yellow(method)

  return bold(method)
}

function readFlag(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (arg === flag)
      return args[i + 1]
    if (arg.startsWith(`${flag}=`))
      return arg.slice(flag.length + 1)
  }

  return undefined
}

function parseFilters(argv: string[]): RouteListFilters {
  return {
    method: readFlag(argv, '--method'),
    path: readFlag(argv, '--path'),
    name: readFlag(argv, '--name'),
    json: argv.includes('--json'),
  }
}

export function collectRouteRows(filters: RouteListFilters = {}): RouteRow[] {
  const byKey = new Map<string, RouteRow>()

  for (const r of listRegisteredRoutes()) {
    const method = String(r.method || 'GET').toUpperCase()
    const uri = String(r.path || '')
    const key = `${method}:${uri}`
    const mw: string[] = Array.isArray(r.middleware) ? [...r.middleware] : []
    const rl = formatRateLimit(r.rateLimit)
    if (rl) mw.push(rl)
    byKey.set(key, {
      method,
      uri,
      handler: formatHandler(r.handler, r.action as { name?: string } | undefined),
      name: String(r.name || ''),
      middleware: mw.join(', '),
    })
  }

  for (const r of (route.routes ?? []) as unknown as Array<Record<string, unknown>>) {
    const method = String(r.method || 'GET').toUpperCase()
    const uri = String(r.path || r.uri || '')
    const key = `${method}:${uri}`
    if (byKey.has(key))
      continue

    byKey.set(key, {
      method,
      uri,
      handler: formatHandler(r.handler ?? r.action ?? ''),
      name: String(r.name || ''),
      middleware: Array.isArray(r.middleware) ? r.middleware.join(', ') : String(r.middleware || ''),
    })
  }

  let rows = [...byKey.values()]

  if (filters.method) {
    const wanted = filters.method.trim().toUpperCase()
    rows = rows.filter(r => r.method === wanted)
  }

  if (filters.path) {
    const needle = filters.path.trim().toLowerCase()
    rows = rows.filter(r => r.uri.toLowerCase().includes(needle))
  }

  if (filters.name) {
    const needle = filters.name.trim().toLowerCase()
    rows = rows.filter(r => r.name.toLowerCase().includes(needle))
  }

  rows.sort((a, b) => {
    const ai = METHOD_ORDER.indexOf(a.method)
    const bi = METHOD_ORDER.indexOf(b.method)
    if (ai !== bi) return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi)

    return a.uri.localeCompare(b.uri)
  })

  return rows
}

function write(line: string): void {
  process.stdout.write(`${line}\n`)
}

async function listRoutes(filters: RouteListFilters): Promise<{ isErr?: boolean, error?: unknown }> {
  try {
    await route.importRoutes()
  }
  catch (error) {
    return { isErr: true, error }
  }

  const rows = collectRouteRows(filters)

  if (filters.json) {
    write(JSON.stringify(rows, null, 2))
    return {}
  }

  if (rows.length === 0) {
    write(italic('No matching routes registered.'))
    return {}
  }

  const table = formatTable(
    ['Method', 'URI', 'Handler', 'Name', 'Middleware'],
    rows.map(r => [
      colorMethod(r.method),
      r.uri,
      r.handler,
      r.name ? cyan(r.name) : dim('-'),
      r.middleware || dim('-'),
    ]),
    // The box is three quarters padding: 112 KB for this repository's routes.
    { border: process.stdout.isTTY ? 'unicode' : 'compact' },
  )

  write('')
  write(table)
  write('')
  write(italic(`${rows.length} route${rows.length === 1 ? '' : 's'} registered.`))
  return {}
}

if (import.meta.main) {
  const filters = parseFilters(process.argv.slice(2))
  const result = await listRoutes(filters)

  if (result?.isErr) {
    console.error(result.error)
    await log.error('Route list failed', result.error)
    process.exit(1)
  }

  process.exit(0)
}

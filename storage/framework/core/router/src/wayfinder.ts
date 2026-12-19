/**
 * Wayfinder-style strongly-typed TypeScript route helper generator.
 *
 * Inspects a {@link StacksRouterInstance}'s registered routes and emits a
 * zero-dependency TypeScript module exporting typed `url(params, query?)`,
 * `method`, and HTML `form(params, query?)` (with `_method` spoofing for
 * PUT/PATCH/DELETE) helpers ready for frontend / stx / SPA usage and
 * `buddy generate:routes`.
 */

import type { StacksRouterInstance } from './stacks-router'
import { getRouterCacheIntrospection, listRegisteredRoutes } from './stacks-router'

export interface WayfinderRouteDescriptor {
  /** Valid TypeScript identifier derived from the route name or method+path. */
  id: string
  /** Registered route name (e.g. `'posts.show'`), if named. */
  name?: string
  /** Uppercase HTTP method (e.g. `'GET'`, `'POST'`, `'DELETE'`). */
  method: string
  /** Normalized route path (e.g. `'/posts/{post}'`). */
  path: string
  /** Required path parameters (including domain parameters if any). */
  requiredParams: string[]
  /** Optional path parameters (`{slug?}`). */
  optionalParams: string[]
  /** Domain pattern if registered under `route.domain(...)`. */
  domain?: string
  paramColumns?: Record<string, string>
  /** String handler path if registered via string action. */
  handler?: string
}

export interface WayfinderOptions {
  /** Optional base URL prepended to generated URLs (default: `''`). */
  baseUrl?: string
  /** Include unnamed routes using derived identifiers (default: `true`). */
  includeUnnamed?: boolean
  /** Optional predicate to filter emitted routes. */
  filter?: (route: WayfinderRouteDescriptor) => boolean
  /** Emit nested `routes` tree for dot-separated route names (default: `true`). */
  emitTree?: boolean
}

export interface WayfinderGenerationResult {
  /** Generated TypeScript source code. */
  code: string
  /** Descriptors of all emitted routes. */
  routes: WayfinderRouteDescriptor[]
}

const RESERVED_IDENTIFIERS = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default',
  'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for',
  'function', 'if', 'import', 'in', 'instanceof', 'new', 'null', 'return', 'super',
  'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while',
  'with', 'yield', 'let', 'static', 'implements', 'interface', 'package', 'private',
  'protected', 'public', 'await', 'routes', 'routesByName',
])

function extractParamsFromPattern(pattern: string): { required: string[], optional: string[] } {
  const required: string[] = []
  const optional: string[] = []
  const seen = new Set<string>()

  // Match {param}, {param?}, {param:column}, {param?:column}
  const curlyRe = /\{([A-Za-z_][\w]*)(?::[^}?]+)?(\?)?\}/g
  for (let match = curlyRe.exec(pattern); match !== null; match = curlyRe.exec(pattern)) {
    const name = match[1]!
    const isOptional = match[2] === '?'
    if (seen.has(name)) continue
    seen.add(name)
    if (isOptional) optional.push(name)
    else required.push(name)
  }

  // Match :param and :param?
  const colonRe = /(?:^|\/):([A-Za-z_][\w]*)(\?)?(?=\/|$)/g
  for (let match = colonRe.exec(pattern); match !== null; match = colonRe.exec(pattern)) {
    const name = match[1]!
    const isOptional = match[2] === '?'
    if (seen.has(name)) continue
    seen.add(name)
    if (isOptional) optional.push(name)
    else required.push(name)
  }

  return { required, optional }
}

function toCamelIdentifier(raw: string): string {
  const parts = raw
    .replace(/[{}?:*]+/g, ' ')
    .split(/[^A-Za-z0-9_]+/)
    .filter(Boolean)

  if (parts.length === 0)
    return 'index'

  let out = parts
    .map((part, idx) => {
      const lower = part.toLowerCase()
      return idx === 0 ? lower : lower.charAt(0).toUpperCase() + lower.slice(1)
    })
    .join('')

  if (/^\d/.test(out))
    out = `r_${out}`
  if (RESERVED_IDENTIFIERS.has(out))
    out = `${out}Route`
  return out
}

function makeUniqueIdentifier(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base)
    return base
  }
  let suffix = 2
  while (used.has(`${base}${suffix}`))
    suffix++
  const candidate = `${base}${suffix}`
  used.add(candidate)
  return candidate
}

function collectRoutesFromRouter(router?: StacksRouterInstance): Array<{
  method: string
  path: string
  name?: string
  domain?: string
  paramColumns?: Record<string, string>
  handler?: string
}> {
  if (router) {
    const introspection = getRouterCacheIntrospection(router)
    if (introspection) {
      const list: Array<{ method: string, path: string, name?: string, domain?: string, paramColumns?: Record<string, string>, handler?: string }> = []
      for (const [key, state] of introspection.routeStates) {
        if (key.startsWith('FALLBACK:'))
          continue
        const idx = key.indexOf(':')
        if (idx === -1) continue
        const rawMethod = key.slice(0, idx)
        const method = (rawMethod.includes('@') ? rawMethod.slice(0, rawMethod.indexOf('@')) : rawMethod).toUpperCase()
        const path = key.slice(idx + 1)
        list.push({
          method,
          path,
          name: state.name,
          domain: state.domain,
          paramColumns: state.paramColumns,
          handler: state.handlerKey,
        })
      }
      return list
    }
  }

  return listRegisteredRoutes().map(r => ({
    method: r.method.toUpperCase(),
    path: r.path,
    name: r.name,
    handler: r.handler,
  }))
}

function buildParamsTypeExpr(required: string[], optional: string[]): string | null {
  if (required.length === 0 && optional.length === 0)
    return null
  const fields: string[] = [
    ...required.map(p => `${JSON.stringify(p)}: WayfinderParamValue`),
    ...optional.map(p => `${JSON.stringify(p)}?: WayfinderParamValue`),
  ]
  return `{ ${fields.join('; ')} }`
}

function buildRouteEntryCode(route: WayfinderRouteDescriptor, baseUrl: string): string {
  const paramsType = buildParamsTypeExpr(route.requiredParams, route.optionalParams)
  const hasRequired = route.requiredParams.length > 0
  const method = route.method.toUpperCase()
  const htmlMethod = method === 'GET' || method === 'HEAD' ? 'get' : 'post'
  const spoofMethod = method !== 'GET' && method !== 'HEAD' && method !== 'POST' ? method : null

  const urlSig = paramsType
    ? (hasRequired
        ? `(params: ${paramsType}, query?: WayfinderQuery): string`
        : `(params?: ${paramsType}, query?: WayfinderQuery): string`)
    : `(query?: WayfinderQuery): string`

  const formSig = paramsType
    ? (hasRequired
        ? `(params: ${paramsType}, query?: WayfinderQuery): WayfinderFormDefinition`
        : `(params?: ${paramsType}, query?: WayfinderQuery): WayfinderFormDefinition`)
    : `(query?: WayfinderQuery): WayfinderFormDefinition`

  if (route.domain) {
    // Replace only the host. Keep the configured scheme, port and deployment path.
    const absolute = /^(https?:)?\/\//i.test(baseUrl)
    const base = new URL(baseUrl || '/', 'https://localhost')
    const scheme = /^https?:/i.test(baseUrl) ? base.protocol : ''
    const port = absolute && base.port ? `:${base.port}` : ''
    baseUrl = `${scheme}//${route.domain}${port}${base.pathname.replace(/\/+$/, '')}`
  }

  const columns = route.paramColumns ? `, ${JSON.stringify(route.paramColumns)}` : ''
  const interpolate = (query: string) =>
    `interpolatePath(${JSON.stringify(route.path)}, ${JSON.stringify(baseUrl)}, ${paramsType ? 'params' : 'undefined'}, ${query}${columns})`
  const urlCallBody = interpolate('query')
  const formActionExpr = interpolate(spoofMethod ? `{ ...query, _method: ${JSON.stringify(spoofMethod)} }` : 'query')

  const formFieldsProp = spoofMethod
    ? `, fields: { _method: ${JSON.stringify(spoofMethod)} }`
    : ''

  return [
    `export const ${route.id} = {`,
    `  method: ${JSON.stringify(method)} as const,`,
    `  path: ${JSON.stringify(route.path)} as const,`,
    ...(route.name ? [`  name: ${JSON.stringify(route.name)} as const,`] : []),
    `  url${urlSig} {`,
    `    return ${urlCallBody}`,
    `  },`,
    `  form${formSig} {`,
    `    return { action: ${formActionExpr}, method: ${JSON.stringify(htmlMethod)} as const${formFieldsProp} }`,
    `  },`,
    `} as const`,
  ].join('\n')
}

interface TreeNode {
  leaf?: string
  children: Map<string, TreeNode>
}

function insertIntoTree(root: TreeNode, segments: string[], identifier: string): void {
  let node = root
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!
    let child = node.children.get(seg)
    if (!child) {
      child = { children: new Map() }
      node.children.set(seg, child)
    }
    node = child
  }
  node.leaf = identifier
}

function renderTree(node: TreeNode, indent = '  '): string {
  const lines: string[] = []
  for (const [key, child] of node.children) {
    const safeKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key)
    if (child.children.size === 0 && child.leaf) {
      lines.push(`${indent}${safeKey}: ${child.leaf},`)
    }
    else if (child.children.size > 0 && !child.leaf) {
      lines.push(`${indent}${safeKey}: {`)
      lines.push(renderTree(child, `${indent}  `))
      lines.push(`${indent}},`)
    }
    else if (child.leaf) {
      lines.push(`${indent}${safeKey}: Object.assign({}, ${child.leaf}, {`)
      lines.push(renderTree(child, `${indent}  `))
      lines.push(`${indent}}),`)
    }
  }
  return lines.join('\n')
}

/**
 * Generate strongly-typed Wayfinder-style route helpers from a `StacksRouterInstance`.
 */
export function generateWayfinderRoutes(
  router?: StacksRouterInstance,
  options: WayfinderOptions = {},
): WayfinderGenerationResult {
  const baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '')
  const includeUnnamed = options.includeUnnamed ?? true
  const emitTree = options.emitTree ?? true

  const rawRoutes = collectRoutesFromRouter(router)
  const usedIds = new Set<string>()
  const descriptors: WayfinderRouteDescriptor[] = []

  for (const entry of rawRoutes) {
    if (!entry.name && !includeUnnamed)
      continue

    const pathParams = extractParamsFromPattern(entry.path)
    const domainParams = entry.domain ? extractParamsFromPattern(entry.domain) : { required: [], optional: [] }
    const requiredParams = [...new Set([...domainParams.required, ...pathParams.required])]
    const optionalParams = [...new Set([...domainParams.optional, ...pathParams.optional])]

    const rawBase = entry.name
      ? entry.name
      : `${entry.method.toLowerCase()}_${entry.path === '/' ? 'index' : entry.path}`
    const id = makeUniqueIdentifier(toCamelIdentifier(rawBase), usedIds)

    const descriptor: WayfinderRouteDescriptor = {
      id,
      ...(entry.name ? { name: entry.name } : {}),
      method: entry.method,
      path: entry.path,
      requiredParams,
      optionalParams,
      ...(entry.paramColumns ? { paramColumns: { ...entry.paramColumns } } : {}),
      ...(entry.domain ? { domain: entry.domain } : {}),
      ...(entry.handler ? { handler: entry.handler } : {}),
    }

    if (options.filter && !options.filter(descriptor))
      continue

    descriptors.push(descriptor)
  }

  const preamble = `/* eslint-disable */
// Auto-generated by Stacks Wayfinder route generator. Do not edit manually.

type WayfinderRouteKeyMembers = {
  getRouteKey?: () => string | number
  getRouteKeyName?: () => string
  slug?: string
  uuid?: string
  id?: string | number
}

export type WayfinderRouteKeyObject = WayfinderRouteKeyMembers | (WayfinderRouteKeyMembers & Record<string, unknown>)
export type WayfinderParamValue = string | number | WayfinderRouteKeyObject
export type WayfinderQuery = Record<string, string | number | boolean | null | undefined | Array<string | number | boolean>>

export interface WayfinderFormDefinition {
  action: string
  method: 'get' | 'post'
  fields?: Record<string, string>
}

function resolveParamValue(value: WayfinderParamValue, column?: string): string {
  if (typeof value === 'object' && value !== null) {
    if (typeof value.getRouteKey === 'function')
      return String(value.getRouteKey())
    const columns = value as Record<string, unknown>
    const key = value.getRouteKeyName?.()
    if (key && columns[key] != null)
      return String(columns[key])
    if (column && columns[column] != null)
      return String(columns[column])
    if (typeof value.slug === 'string' && value.slug.length > 0)
      return value.slug
    if (typeof value.uuid === 'string' && value.uuid.length > 0)
      return value.uuid
    if (value.id !== undefined)
      return String(value.id)
  }
  return String(value)
}

function buildQueryString(query?: WayfinderQuery): string {
  if (!query) return ''
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      for (const item of value) params.append(key, String(item))
    }
    else {
      params.set(key, String(value))
    }
  }
  const qs = params.toString()
  return qs ? \`?\${qs}\` : ''
}

function interpolatePath(
  template: string,
  baseUrl: string,
  params?: Record<string, WayfinderParamValue | undefined>,
  query?: WayfinderQuery,
  columns?: Record<string, string>,
): string {
  let resolved = template
  const extraQuery: WayfinderQuery = { ...(query ?? {}) }

  const hostKeys = new Set<string>()
  baseUrl = baseUrl.replace(/\\{([A-Za-z_]\\w*)\\}/g, (_, key: string) => {
    const value = params?.[key]
    if (value == null)
      throw new Error(\`Missing required route parameter: \${key}\`)
    const label = resolveParamValue(value)
    if (!/^[a-z0-9_-]+$/i.test(label))
      throw new Error(\`Invalid domain label for \${key}\`)
    hostKeys.add(key)
    return label
  })

  if (params) {
    for (const [key, rawValue] of Object.entries(params)) {
      if (rawValue === undefined || rawValue === null) continue
      const encoded = encodeURIComponent(resolveParamValue(rawValue, columns?.[key]))
      const escapedKey = key.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&')
      const curlyRe = new RegExp(\`\\\\{\${escapedKey}(?::[^}?]+)?\\\\??\\\\}\`, 'g')
      const colonRe = new RegExp(\`(^|\\\\/):(\${escapedKey})\\\\??(?=\\\\/|$)\`, 'g')
      if (curlyRe.test(resolved)) {
        resolved = resolved.replace(curlyRe, encoded)
      }
      else if (colonRe.test(resolved)) {
        resolved = resolved.replace(colonRe, \`$1\${encoded}\`)
      }
      else if (!hostKeys.has(key) && !(key in extraQuery)) {
        extraQuery[key] = resolveParamValue(rawValue)
      }
    }
  }

  // Strip unfilled optional segments
  resolved = resolved
    .replace(/\\/\\{[A-Za-z_][\\w]*(?::[^}?]+)?\\?\\}/g, '')
    .replace(/\\{[A-Za-z_][\\w]*(?::[^}?]+)?\\?\\}/g, '')
    .replace(/\\/:[A-Za-z_][\\w]*\\?(?=\\/|$)/g, '')

  const missing: string[] = []
  for (const match of resolved.matchAll(/\\{([A-Za-z_][\\w]*)(?::[^}?]+)?\\}/g))
    missing.push(match[1]!)
  for (const match of resolved.matchAll(/(?:^|\\/):([A-Za-z_][\\w]*)(?=\\/|$)/g))
    missing.push(match[1]!)
  if (missing.length > 0)
    throw new Error(\`Missing required route parameter(s): \${[...new Set(missing)].join(', ')} for template "\${template}"\`)

  if (!resolved) resolved = '/'
  return \`\${baseUrl}\${resolved}\${buildQueryString(extraQuery)}\`
}
`

  const entriesCode = descriptors.map(d => buildRouteEntryCode(d, baseUrl)).join('\n\n')

  // A single named match() can register several methods. Keep every direct
  // export, and preserve the last method in each lookup without duplicate keys.
  const byName = new Map<string, WayfinderRouteDescriptor>()
  for (const descriptor of descriptors) {
    if (descriptor.name)
      byName.set(descriptor.name, descriptor)
  }
  const namedEntries = [...byName.values()]
  const routesByNameCode = namedEntries.length > 0
    ? `export const routesByName = {\n${namedEntries.map(d => `  ${JSON.stringify(d.name!)}: ${d.id},`).join('\n')}\n} as const\n`
    : `export const routesByName = {} as const\n`

  let treeCode = ''
  if (emitTree) {
    const root: TreeNode = { children: new Map() }
    for (const d of namedEntries) {
      const segments = d.name!.split('.').filter(Boolean)
      if (segments.length > 0)
        insertIntoTree(root, segments, d.id)
    }
    const body = renderTree(root)
    treeCode = body
      ? `\nexport const routes = {\n${body}\n} as const\n`
      : `\nexport const routes = {} as const\n`
  }

  const sections = [preamble, entriesCode, routesByNameCode + treeCode].filter(Boolean)
  return {
    code: `${sections.join('\n\n')}\n`,
    routes: descriptors,
  }
}

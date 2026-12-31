/**
 * Bounded insertion-order cache, domain pattern matching, and route parameter
 * constraint helpers extracted from `stacks-router.ts`.
 */

import type { EnhancedRequest } from '@stacksjs/bun-router/runtime'

/**
 * Minimal insertion-order bounded map used for router hot-path caches.
 * Refreshes key order on write so newer entries survive eviction longer.
 */
export class BoundedMap<K, V> {
  private map: Map<K, V> | undefined

  constructor(private readonly max: number) {}

  get(key: K): V | undefined {
    return this.map?.get(key)
  }

  has(key: K): boolean {
    return this.map?.has(key) ?? false
  }

  set(key: K, value: V): this {
    const map = this.map ??= new Map()
    if (map.has(key))
      map.delete(key)
    map.set(key, value)

    if (map.size > this.max) {
      const oldest = map.keys().next().value
      if (oldest !== undefined)
        map.delete(oldest)
    }

    return this
  }

  delete(key: K): boolean {
    return this.map?.delete(key) ?? false
  }

  clear(): void {
    this.map = undefined
  }

  get size(): number {
    return this.map?.size ?? 0
  }
}

export interface DomainConstraintState {
  domainRegex?: RegExp
  domainParams?: string[]
  paramConstraints?: Record<string, RegExp>
}

export function compileParamConstraint(pattern: string | RegExp): RegExp {
  const source = pattern instanceof RegExp ? pattern.source : pattern
  const flags = pattern instanceof RegExp ? pattern.flags.replace(/[gy]/g, '') : ''
  const stripped = source.replace(/^\^/, '').replace(/\$$/, '')
  return new RegExp(`^(?:${stripped})$`, flags)
}

export function compileDomainPattern(domain: string): { regex: RegExp, params: string[] } {
  const params: string[] = []
  let regexSource = ''
  const tokenRe = /\{([A-Za-z_][\w]*)\}/g
  let lastIdx = 0

  for (let match = tokenRe.exec(domain); match !== null; match = tokenRe.exec(domain)) {
    const literal = domain.slice(lastIdx, match.index).replace(/[.+?^${}()|[\]\\*]/g, '\\$&')
    regexSource += literal
    params.push(match[1]!)
    regexSource += '([^.]+)'
    lastIdx = match.index + match[0].length
  }

  regexSource += domain.slice(lastIdx).replace(/[.+?^${}()|[\]\\*]/g, '\\$&')
  return {
    regex: new RegExp(`^${regexSource}$`, 'i'),
    params,
  }
}

export function extractRequestHostname(req: Request): string {
  const hostHeader = req.headers.get('host')?.trim()

  if (hostHeader) {
    if (hostHeader.startsWith('[')) {
      const end = hostHeader.indexOf(']')
      return (end === -1 ? hostHeader : hostHeader.slice(0, end + 1)).toLowerCase()
    }

    const colon = hostHeader.indexOf(':')
    return (colon === -1 ? hostHeader : hostHeader.slice(0, colon)).toLowerCase()
  }

  try {
    return new URL(req.url).hostname.toLowerCase()
  }
  catch {
    return ''
  }
}

export function matchDomainAndConstraints(
  req: EnhancedRequest,
  routeState: DomainConstraintState | undefined,
  globalParamPatterns?: Map<string, RegExp>,
): boolean {
  if (routeState?.domainRegex) {
    const hostname = extractRequestHostname(req as unknown as Request)
    const match = routeState.domainRegex.exec(hostname)
    if (!match)
      return false

    if (routeState.domainParams && routeState.domainParams.length > 0) {
      req.params ??= {}

      for (let i = 0; i < routeState.domainParams.length; i++) {
        req.params[routeState.domainParams[i]!] = match[i + 1] ?? ''
      }
    }
  }

  const routeConstraints = routeState?.paramConstraints
  const hasGlobal = globalParamPatterns !== undefined && globalParamPatterns.size > 0
  if (!routeConstraints && !hasGlobal)
    return true

  const params = req.params
  if (!params)
    return true

  for (const [paramName, rawVal] of Object.entries(params)) {
    if (rawVal === undefined)
      continue

    const constraint = routeConstraints?.[paramName] ?? globalParamPatterns?.get(paramName)
    if (constraint && !constraint.test(String(rawVal)))
      return false
  }

  return true
}

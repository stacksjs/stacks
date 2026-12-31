/**
 * Laravel 11/12 immutable `Uri` fluent builder and query-string inspector.
 */

/** Common URI schemes with autocomplete while allowing any custom scheme. */
// eslint-disable-next-line ts/no-empty-object-type
export type UriScheme = 'http' | 'https' | 'ws' | 'wss' | 'ftp' | 'ftps' | 'mailto' | 'file' | 'data' | (string & {})

export type UriQueryValue = string | number | boolean | null | undefined | UriQueryValue[] | { [key: string]: UriQueryValue }

interface ParsedUriParts {
  scheme: string | null
  user: string | null
  password: string | null
  host: string | null
  port: number | null
  path: string
  query: Record<string, unknown>
  fragment: string | null
  hasAuthority?: boolean
}

const UNSAFE_QUERY_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function safeDecodeUriComponent(raw: string): string {
  try {
    return decodeURIComponent(raw)
  }
  catch {
    return raw
  }
}

function cloneQueryValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) return []

    seen.add(value)
    const out = value.map(item => cloneQueryValue(item, seen))
    seen.delete(value)
    return out
  }

  if (value !== null && typeof value === 'object') {
    if (seen.has(value)) return {}

    seen.add(value)
    const out: Record<string, unknown> = {}

    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (UNSAFE_QUERY_KEYS.has(k))
        continue

      out[k] = cloneQueryValue(v, seen)
    }

    seen.delete(value)
    return out
  }

  return value
}

function cloneQuery(query: Record<string, unknown>): Record<string, unknown> {
  return cloneQueryValue(query) as Record<string, unknown>
}

function parseQueryString(raw: string): Record<string, unknown> {
  const cleaned = raw.startsWith('?') ? raw.slice(1) : raw
  if (!cleaned)
    return {}

  const result: Record<string, unknown> = {}
  const pairs = cleaned.split('&')

  for (const pair of pairs) {
    if (!pair)
      continue

    const eqIdx = pair.indexOf('=')
    const rawKey = eqIdx === -1 ? pair : pair.slice(0, eqIdx)
    const rawVal = eqIdx === -1 ? '' : pair.slice(eqIdx + 1)

    const key = safeDecodeUriComponent(rawKey.replace(/\+/g, ' '))
    const value = safeDecodeUriComponent(rawVal.replace(/\+/g, ' '))

    // Support bracket array notation like `tags[]=a&tags[]=b` or `tags[0]=a`
    const arrayMatch = /^([^\[]+)\[\d*\]$/.exec(key)

    if (arrayMatch) {
      const baseKey = arrayMatch[1]!
      if (UNSAFE_QUERY_KEYS.has(baseKey))
        continue

      const existing = Object.prototype.hasOwnProperty.call(result, baseKey) ? result[baseKey] : undefined

      if (Array.isArray(existing)) {
        existing.push(value)
      }
      else if (existing !== undefined) {
        result[baseKey] = [existing, value]
      }
      else {
        result[baseKey] = [value]
      }
      continue
    }

    // Support nested key notation like `filter[status]=active`
    const nestedMatch = /^([^\[]+)\[([^\]]+)\]$/.exec(key)

    if (nestedMatch) {
      const baseKey = nestedMatch[1]!
      const subKey = nestedMatch[2]!
      if (UNSAFE_QUERY_KEYS.has(baseKey) || UNSAFE_QUERY_KEYS.has(subKey))
        continue

      const existing = Object.prototype.hasOwnProperty.call(result, baseKey) ? result[baseKey] : undefined
      const obj = existing && typeof existing === 'object' && !Array.isArray(existing)
        ? (existing as Record<string, unknown>)
        : {}
      obj[subKey] = value
      result[baseKey] = obj
      continue
    }

    if (UNSAFE_QUERY_KEYS.has(key))
      continue

    if (Object.prototype.hasOwnProperty.call(result, key)) {
      const existing = result[key]

      if (Array.isArray(existing)) {
        existing.push(value)
      }
      else {
        result[key] = [existing, value]
      }
    }
    else {
      result[key] = value
    }
  }

  return result
}

function serializeQueryEntries(query: Record<string, unknown>): string[] {
  const parts: string[] = []

  const appendEntry = (key: string, value: unknown): void => {
    if (value === undefined)
      return

    if (value === null) {
      parts.push(encodeURIComponent(key))
      return
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        appendEntry(`${key}[]`, item)
      }

      return
    }

    if (typeof value === 'object') {
      for (const [subKey, subVal] of Object.entries(value as Record<string, unknown>)) {
        appendEntry(`${key}[${subKey}]`, subVal)
      }

      return
    }

    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
  }

  for (const [key, value] of Object.entries(query)) {
    appendEntry(key, value)
  }

  return parts
}

function serializeQueryString(query: Record<string, unknown>): string {
  return serializeQueryEntries(query).join('&')
}

function parsePathQueryFragment(raw: string): { path: string, query: Record<string, unknown>, fragment: string | null } {
  let rest = raw
  let fragment: string | null = null
  const hashIdx = rest.indexOf('#')

  if (hashIdx !== -1) {
    fragment = rest.slice(hashIdx + 1)
    rest = rest.slice(0, hashIdx)
  }

  let queryStr = ''
  const qIdx = rest.indexOf('?')

  if (qIdx !== -1) {
    queryStr = rest.slice(qIdx + 1)
    rest = rest.slice(0, qIdx)
  }

  return {
    path: rest,
    query: parseQueryString(queryStr),
    fragment,
  }
}

function parseUriString(input: string): ParsedUriParts {
  const trimmed = input.trim()

  if (!trimmed) {
    return {
      scheme: null,
      user: null,
      password: null,
      host: null,
      port: null,
      path: '',
      query: {},
      fragment: null,
      hasAuthority: false,
    }
  }

  // Full URI with scheme and authority (e.g. `https://example.com:8080/path?a=1#frag`, `file:///etc/hosts`)
  const hasSchemeAuthority = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)

  if (hasSchemeAuthority) {
    const parsed = new URL(trimmed)
    const scheme = parsed.protocol.replace(/:$/, '').toLowerCase()
    const port = parsed.port ? Number(parsed.port) : null
    const fragment = parsed.hash ? parsed.hash.slice(1) : null
    // Preserve empty path when original had no trailing slash after authority
    let path = parsed.pathname
    const afterScheme = trimmed.slice(trimmed.indexOf('://') + 3)
    const authorityEnd = afterScheme.search(/[/?#]/)

    if (authorityEnd === -1 || afterScheme[authorityEnd] !== '/') {
      if (path === '/')
        path = ''
    }

    return {
      scheme,
      user: parsed.username ? safeDecodeUriComponent(parsed.username) : null,
      password: parsed.password ? safeDecodeUriComponent(parsed.password) : null,
      host: parsed.hostname || null,
      port,
      path,
      query: parseQueryString(parsed.search),
      fragment,
      hasAuthority: true,
    }
  }

  // Protocol-relative URI with authority (e.g. `//evil.com:8080/path?a=1#frag`, `//[::1]:8080/api`)
  if (trimmed.startsWith('//')) {
    const parsed = new URL(`http:${trimmed}`)
    const afterSlashes = trimmed.slice(2)
    const authorityEnd = afterSlashes.search(/[/?#]/)
    const rawAuthority = authorityEnd === -1 ? afterSlashes : afterSlashes.slice(0, authorityEnd)
    const hostPortPart = rawAuthority.includes('@') ? rawAuthority.slice(rawAuthority.lastIndexOf('@') + 1) : rawAuthority
    let port: number | null = parsed.port ? Number(parsed.port) : null
    // Preserve explicit `:80` when dummy `http:` scheme caused WHATWG URL to elide default port 80
    if (port === null && /(?:^|\])?:80$/.test(hostPortPart) && !hostPortPart.endsWith(']')) {
      port = 80
    }

    const fragment = parsed.hash ? parsed.hash.slice(1) : null
    let path = parsed.pathname

    if (authorityEnd === -1 || afterSlashes[authorityEnd] !== '/') {
      if (path === '/')
        path = ''
    }

    return {
      scheme: null,
      user: parsed.username ? safeDecodeUriComponent(parsed.username) : null,
      password: parsed.password ? safeDecodeUriComponent(parsed.password) : null,
      host: parsed.hostname || null,
      port,
      path,
      query: parseQueryString(parsed.search),
      fragment,
      hasAuthority: true,
    }
  }

  // RFC 3986 scheme-only URI without authority (e.g. `javascript:alert(1)`, `data:text/html,...`, `mailto:a@b.com`)
  const schemeOnlyMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):([\s\S]*)$/.exec(trimmed)

  if (schemeOnlyMatch) {
    const scheme = schemeOnlyMatch[1]!.toLowerCase()
    const rest = schemeOnlyMatch[2]!
    const { path, query, fragment } = parsePathQueryFragment(rest)
    return {
      scheme,
      user: null,
      password: null,
      host: null,
      port: null,
      path,
      query,
      fragment,
      hasAuthority: false,
    }
  }

  // Relative URI (`/posts/1?sort=asc#top` or `posts/1?a=1`)
  const { path, query, fragment } = parsePathQueryFragment(trimmed)
  return {
    scheme: null,
    user: null,
    password: null,
    host: null,
    port: null,
    path,
    query,
    fragment,
    hasAuthority: false,
  }
}

/**
 * Immutable query-string inspector returned by `uri.query()`.
 */
export class UriQueryString {
  private readonly data: Record<string, unknown>

  constructor(data: Record<string, unknown>) {
    this.data = cloneQuery(data)
  }

  all(): Record<string, unknown> {
    return cloneQuery(this.data)
  }

  get<T = unknown>(key: string): T | undefined
  get<T>(key: string, defaultValue: T): T
  get<T = unknown>(key: string, defaultValue?: T): T | undefined {
    if (Object.prototype.hasOwnProperty.call(this.data, key))
      return cloneQueryValue(this.data[key]) as T

    return defaultValue
  }

  has(key: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.data, key)
  }

  missing(key: string): boolean {
    return !this.has(key)
  }

  string(key: string, defaultValue = ''): string {
    if (!this.has(key))
      return defaultValue

    const val = this.data[key]
    return val == null ? defaultValue : String(val)
  }

  integer(key: string, defaultValue = 0): number {
    if (!this.has(key))
      return defaultValue

    const parsed = Number.parseInt(String(this.data[key]), 10)
    return Number.isNaN(parsed) ? defaultValue : parsed
  }

  float(key: string, defaultValue = 0): number {
    if (!this.has(key))
      return defaultValue

    const parsed = Number.parseFloat(String(this.data[key]))
    return Number.isNaN(parsed) ? defaultValue : parsed
  }

  boolean(key: string, defaultValue = false): boolean {
    if (!this.has(key))
      return defaultValue

    const raw = String(this.data[key]).toLowerCase()
    if (raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes')
      return true
    if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'no' || raw === '')
      return false

    return defaultValue
  }

  isEmpty(): boolean {
    return Object.keys(this.data).length === 0
  }

  keys(): string[] {
    return Object.keys(this.data)
  }

  toString(): string {
    return serializeQueryString(this.data)
  }

  decode(): string {
    return safeDecodeUriComponent(this.toString())
  }
}

/**
 * Immutable fluent URI builder (Laravel 11/12 `Uri` parity).
 */
export class Uri {
  private readonly parts: ParsedUriParts

  private constructor(parts: ParsedUriParts) {
    this.parts = {
      ...parts,
      query: cloneQuery(parts.query),
    }
  }

  /** Parse a URI string (absolute or relative) into an immutable `Uri`. */
  static of(uri = ''): Uri {
    return new Uri(parseUriString(uri))
  }

  /** Alias for `Uri.of(uri)`. */
  static to(uri: string): Uri {
    return Uri.of(uri)
  }

  scheme(): UriScheme | null {
    return this.parts.scheme
  }

  user(withPassword = false): string | null {
    if (!this.parts.user)
      return null
    if (withPassword && this.parts.password !== null)
      return `${this.parts.user}:${this.parts.password}`

    return this.parts.user
  }

  password(): string | null {
    return this.parts.password
  }

  host(): string | null {
    return this.parts.host
  }

  port(): number | null {
    return this.parts.port
  }

  path(): string {
    return this.parts.path
  }

  pathSegments(): string[] {
    return this.parts.path
      .split('/')
      .filter(segment => segment.length > 0)
  }

  query(): UriQueryString {
    return new UriQueryString(this.parts.query)
  }

  fragment(): string | null {
    return this.parts.fragment
  }

  withScheme(scheme: UriScheme | null): Uri {
    if (scheme === null || scheme === '') {
      return new Uri({ ...this.parts, scheme: null })
    }

    const normalized = scheme.replace(/:(?:\/\/)?$/, '').toLowerCase()
    if (!/^[a-z][a-z0-9+.-]*$/.test(normalized)) {
      throw new TypeError(`Invalid URI scheme: "${scheme}"`)
    }

    return new Uri({ ...this.parts, scheme: normalized })
  }

  withUser(user: string | null, password: string | null = null): Uri {
    return new Uri({ ...this.parts, user, password: user ? password : null })
  }

  withHost(host: string | null): Uri {
    if (host === null || host === '') {
      return new Uri({ ...this.parts, host: null, hasAuthority: false })
    }
    // Reject delimiters, whitespace, and control characters to prevent authority/query/fragment/CRLF injection
    // eslint-disable-next-line no-control-regex
    if (/[/?#\\@\s\u0000-\u001F\u007F]/.test(host)) {
      throw new TypeError(`Invalid URI host: "${host}"`)
    }

    if (host.startsWith('[')) {
      if (!/^\[[0-9a-fA-F:.]+\]$/.test(host)) {
        throw new TypeError(`Invalid IPv6 URI host: "${host}"`)
      }
    }
    else if (host.includes(':')) {
      throw new TypeError(`Invalid URI host (use withPort for ports): "${host}"`)
    }

    return new Uri({ ...this.parts, host, hasAuthority: true })
  }

  withPort(port: number | null): Uri {
    if (port !== null && (!Number.isInteger(port) || port < 0 || port > 65535)) {
      throw new RangeError(`Invalid URI port: ${port}`)
    }

    return new Uri({ ...this.parts, port: port ?? null })
  }

  withPath(path: string): Uri {
    // Reject query/fragment delimiters and control characters (including CR/LF)
    // eslint-disable-next-line no-control-regex
    if (/[?#\u0000-\u001F\u007F]/.test(path)) {
      throw new TypeError(`Invalid URI path: "${path}"`)
    }

    if (!this.parts.host && !this.parts.hasAuthority && path.startsWith('//')) {
      throw new TypeError(`Relative URI path must not start with "//": "${path}"`)
    }

    return new Uri({ ...this.parts, path })
  }

  /** Merge `query` parameters into the existing query string (or replace when `merge` is `false`). */
  withQuery(query: Readonly<Record<string, unknown>>, merge = true): Uri {
    const next = merge ? cloneQuery(this.parts.query) : {}

    for (const [k, v] of Object.entries(query)) {
      if (UNSAFE_QUERY_KEYS.has(k))
        continue

      if (v === undefined)
        delete next[k]
      else
        next[k] = cloneQueryValue(v)
    }

    return new Uri({ ...this.parts, query: next })
  }

  /** Add query parameters only for keys not already present in the URI. */
  withQueryIfMissing(query: Readonly<Record<string, unknown>>): Uri {
    const next = cloneQuery(this.parts.query)

    for (const [k, v] of Object.entries(query)) {
      if (UNSAFE_QUERY_KEYS.has(k))
        continue

      if (!Object.prototype.hasOwnProperty.call(next, k) && v !== undefined) {
        next[k] = cloneQueryValue(v)
      }
    }

    return new Uri({ ...this.parts, query: next })
  }

  /** Remove one or more query parameter keys from the URI. */
  withoutQuery(keys: string | readonly string[]): Uri {
    const next = cloneQuery(this.parts.query)
    const list = Array.isArray(keys) ? keys : [keys]

    for (const key of list) {
      delete next[key]
    }

    return new Uri({ ...this.parts, query: next })
  }

  /** Replace the entire query string with `query`. */
  replaceQuery(query: Readonly<Record<string, unknown>>): Uri {
    return this.withQuery(query, false)
  }

  /** Append one or more values onto an array query parameter without overwriting existing items. */
  pushOntoQuery(key: string, value: unknown): Uri {
    if (UNSAFE_QUERY_KEYS.has(key))
      return new Uri({ ...this.parts, query: cloneQuery(this.parts.query) })

    const next = cloneQuery(this.parts.query)
    const valuesToAdd = Array.isArray(value) ? value.map(item => cloneQueryValue(item)) : [cloneQueryValue(value)]
    const existing = Object.prototype.hasOwnProperty.call(next, key) ? next[key] : undefined

    if (Array.isArray(existing)) {
      next[key] = [...existing, ...valuesToAdd]
    }
    else if (existing !== undefined) {
      next[key] = [existing, ...valuesToAdd]
    }
    else {
      next[key] = valuesToAdd
    }

    return new Uri({ ...this.parts, query: next })
  }

  withFragment(fragment: string | null): Uri {
    if (fragment === null) {
      return new Uri({ ...this.parts, fragment: null })
    }
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001F\u007F]/.test(fragment)) {
      throw new TypeError(`Invalid URI fragment: "${fragment}"`)
    }

    const normalized = fragment.replace(/^#/, '')
    return new Uri({ ...this.parts, fragment: normalized })
  }

  toString(): string {
    let out = ''
    const hasAuthority = Boolean(
      this.parts.host
      || this.parts.user
      || this.parts.port !== null
      || this.parts.hasAuthority,
    )

    if (this.parts.scheme) {
      out += hasAuthority ? `${this.parts.scheme}://` : `${this.parts.scheme}:`
    }
    else if (hasAuthority) {
      out += '//'
    }

    if (this.parts.host) {
      if (this.parts.user) {
        out += encodeURIComponent(this.parts.user)

        if (this.parts.password !== null) {
          out += `:${encodeURIComponent(this.parts.password)}`
        }

        out += '@'
      }

      out += this.parts.host

      if (this.parts.port !== null) {
        const isDefaultHttp = this.parts.scheme === 'http' && this.parts.port === 80
        const isDefaultHttps = this.parts.scheme === 'https' && this.parts.port === 443

        if (!isDefaultHttp && !isDefaultHttps) {
          out += `:${this.parts.port}`
        }
      }
    }

    if (this.parts.path) {
      if (this.parts.host && !this.parts.path.startsWith('/')) {
        out += `/${this.parts.path}`
      }
      else {
        out += this.parts.path
      }
    }

    const qs = serializeQueryString(this.parts.query)

    if (qs) {
      out += `?${qs}`
    }

    if (this.parts.fragment !== null) {
      out += `#${this.parts.fragment}`
    }

    return out
  }

  /** Alias for `toString()`. */
  value(): string {
    return this.toString()
  }

  /** Return the percent-decoded URI string. */
  decode(): string {
    return safeDecodeUriComponent(this.toString())
  }

  toJSON(): string {
    return this.toString()
  }
}

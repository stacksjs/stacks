import type { SocksClientOptions } from './socks'
import type { ProxyData, WhoIsDefaultParsedData, WhoIsOptions, WhoIsRawResponse, WhoIsResponse } from './types'
import { lookup as dnsLookup } from 'node:dns/promises'
import Net from 'node:net'
import { log } from '@stacksjs/logging'
import { IANA_CHK_URL, PARAMETERS, SERVERS } from './constants'
import { encodeIPv6, SocksClient } from './socks'
import { ProxyType } from './types'
import { shallowCopy } from './utils'

const DEFAULT_FETCH_TIMEOUT_MS = 10_000
const DEFAULT_MAX_REFERRAL_HOPS = 3
const DEFAULT_RDAP_BASE_URL = 'https://rdap.org/domain/'
const MAX_RDAP_RESPONSE_BYTES = 1024 * 1024 // 1 MiB
const MAX_RDAP_REDIRECTS = 3

function parseIpv4Part(part: string): number | null {
  if (!part) return null
  if (/^0x[0-9a-f]+$/i.test(part)) return Number.parseInt(part.slice(2), 16)
  if (/^0[0-7]+$/.test(part)) return Number.parseInt(part, 8)
  if (/^\d+$/.test(part)) return Number.parseInt(part, 10)

  return null
}

/** Parse standard dotted-quad AND shorthand/octal/hex/integer IPv4 forms (e.g. `127.1`, `0x7f000001`, `2130706433`). */
function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split('.')
  if (parts.length < 1 || parts.length > 4)
    return null

  const nums: number[] = []

  for (const part of parts) {
    const n = parseIpv4Part(part)
    if (n === null || !Number.isFinite(n) || n < 0)
      return null

    nums.push(n)
  }

  let ip32 = 0

  if (nums.length === 1) {
    if (nums[0]! > 0xFFFFFFFF) return null

    ip32 = nums[0]! >>> 0
  }
  else if (nums.length === 2) {
    if (nums[0]! > 0xFF || nums[1]! > 0xFFFFFF) return null

    ip32 = (((nums[0]! << 24) >>> 0) | nums[1]!) >>> 0
  }
  else if (nums.length === 3) {
    if (nums[0]! > 0xFF || nums[1]! > 0xFF || nums[2]! > 0xFFFF) return null

    ip32 = (((nums[0]! << 24) >>> 0) | (nums[1]! << 16) | nums[2]!) >>> 0
  }
  else {
    if (nums.some(n => n > 0xFF)) return null

    ip32 = (((nums[0]! << 24) >>> 0) | (nums[1]! << 16) | (nums[2]! << 8) | nums[3]!) >>> 0
  }

  return [(ip32 >>> 24) & 0xFF, (ip32 >>> 16) & 0xFF, (ip32 >>> 8) & 0xFF, ip32 & 0xFF]
}

function isPrivateIpv4([a, b]: [number, number, number, number]): boolean {
  if (a === 0 || a === 10 || a === 127)
    return true
  if (a === 100 && b >= 64 && b <= 127)
    return true
  if (a === 169 && b === 254)
    return true
  if (a === 172 && b >= 16 && b <= 31)
    return true
  if (a === 192 && b === 168)
    return true
  if (a >= 224)
    return true

  return false
}

function isPrivateHost(rawHost: string): boolean {
  const host = (rawHost.trim().replace(/^\[|\]$/g, '').split('%')[0] ?? '').replace(/\.+$/, '').toLowerCase()
  if (!host)
    return true

  if (
    host === 'localhost'
    || !host.includes('.') && !host.includes(':')
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.localdomain')
    || host.endsWith('.home.arpa')
    || host.endsWith('.internal')
    || host === 'metadata.goog'
    || host === 'metadata.google.internal'
  ) {
    return true
  }

  const ipv4 = parseIpv4(host)
  if (ipv4)
    return isPrivateIpv4(ipv4)

  if (host.includes(':')) {
    try {
      const buf = encodeIPv6(host)
      const groups: number[] = []
      for (let i = 0; i < 8; i++)
        groups.push(buf.readUInt16BE(i * 2))
      const g0 = groups[0]!
      const g1 = groups[1]!
      const last4: [number, number, number, number] = [
        (groups[6]! >> 8) & 0xFF,
        groups[6]! & 0xFF,
        (groups[7]! >> 8) & 0xFF,
        groups[7]! & 0xFF,
      ]
      if (groups.every(g => g === 0)) // ::
        return true
      if (groups.slice(0, 7).every(g => g === 0) && groups[7] === 1) // ::1
        return true
      if ((g0 & 0xFFC0) === 0xFE80) // fe80::/10
        return true
      if ((g0 & 0xFFC0) === 0xFEC0) // fec0::/10
        return true
      if ((g0 & 0xFE00) === 0xFC00) // fc00::/7
        return true
      if ((g0 & 0xFF00) === 0xFF00) // ff00::/8
        return true
      if (g0 === 0x2001 && g1 === 0x0DB8) // documentation 2001:db8::/32
        return true
      if (g0 === 0x2001 && g1 === 0x0000) // Teredo 2001::/32
        return true
      if (g0 === 0x2002) // 6to4 2002::/16
        return true
      if (groups.slice(0, 5).every(g => g === 0) && groups[5] === 0xFFFF) // ::ffff:0:0/96
        return isPrivateIpv4(last4)
      if (groups.slice(0, 4).every(g => g === 0) && groups[4] === 0xFFFF && groups[5] === 0) // SIIT ::ffff:0:0:0/96
        return isPrivateIpv4(last4)
      if (groups.slice(0, 6).every(g => g === 0)) // IPv4-compatible ::/96
        return isPrivateIpv4(last4)
      if (g0 === 0x0064 && g1 === 0xFF9B && (groups[2] === 0 || groups[2] === 1)) // NAT64 64:ff9b::/96 & 64:ff9b:1::/48
        return isPrivateIpv4(last4)

      return false
    }
    catch {
      return true
    }
  }

  return false
}

export interface WhoIsTargetOptions {
  allowCustomPort?: boolean
  allowPrivateHost?: boolean
}

export interface TcpWhoisOptions extends WhoIsTargetOptions {
  timeoutMs?: number
}

export interface RdapLookupOptions extends WhoIsTargetOptions {
  endpoint?: string
  timeoutMs?: number
  parse?: boolean
}

export type WhoIsServerTld = keyof typeof SERVERS

/**
 * Validate a WHOIS server hostname/IP and port against SSRF and arbitrary port-scanning.
 * By default only public hostnames/IPs on standard WHOIS port 43 are allowed.
 */
export function validateWhoisTarget(
  server: string,
  port: number,
  options?: WhoIsTargetOptions,
): void {
  // eslint-disable-next-line no-control-regex
  if (typeof server !== 'string' || /[\u0000-\u001F\u007F]/.test(server))
    throw new Error(`Invalid WHOIS server host: "${server}"`)

  const host = server.trim()
  if (!host || /[\s/\\@]/.test(host))
    throw new Error(`Invalid WHOIS server host: "${server}"`)

  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error(`Invalid WHOIS server port: ${port}`)

  if (port !== 43 && !options?.allowCustomPort)
    throw new Error(`Disallowed WHOIS port ${port}: only port 43 is allowed unless allowCustomPort is enabled`)

  const strippedHost = host.replace(/^\[|\]$/g, '')
  const isIp = parseIpv4(strippedHost) !== null || strippedHost.includes(':')
  if (!isIp && !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*\.?$/.test(host))
    throw new Error(`Invalid WHOIS server hostname: "${server}"`)

  if (!options?.allowPrivateHost && isPrivateHost(host))
    throw new Error(`Disallowed private or loopback WHOIS server host: "${server}"`)
}

/**
 * Extract a referral WHOIS server from a registry WHOIS response (e.g. Verisign thin registry).
 */
export function extractWhoisReferral(rawData: string): string | null {
  const patterns = [
    /^[ \t]*Registrar WHOIS Server:[ \t]*(\S+)/im,
    /^[ \t]*Whois Server:[ \t]*(\S+)/im,
    /^[ \t]*ReferralServer:[ \t]*(\S+)/im,
    /^[ \t]*refer:[ \t]*(\S+)/im,
  ]

  for (const pattern of patterns) {
    const match = rawData.match(pattern)
    if (!match?.[1])
      continue

    let candidate = match[1].trim()
    candidate = candidate.replace(/^(?:r?whois|https?):\/\//i, '')
    candidate = candidate.replace(/\/.*$/, '')
    candidate = candidate.replace(/:43$/, '')
    if (candidate && !candidate.includes(':') && /^[a-zA-Z0-9.-]+$/.test(candidate))
      return candidate.toLowerCase()
  }

  return null
}

/**
 * Find the WhoIs server for the TLD from IANA WhoIs service. The TLD is searched and the response is parsed to extract the WhoIs server
 *
 * @param tld TLD of the domain
 * @param timeoutMs Fetch timeout in milliseconds (default: 10000)
 * @returns WhoIs server which hosts the information for the domains of the TLD
 */
export async function findWhoIsServer(tld: string, timeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS): Promise<string> {
  const normalizedTld = tld.trim().toLowerCase()
  if (!normalizedTld)
    return ''

  const chkURL = `${IANA_CHK_URL}${encodeURIComponent(normalizedTld)}`

  try {
    const res = await fetch(chkURL, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res.ok)
      return parseIanaWhoisServer(await res.text())
  }
  catch (err) {
    console.error('Error in getting WhoIs server data from IANA', err)
  }

  return ''
}

/**
 * Perform an RDAP HTTPS lookup for a domain and normalize into WhoIsResponse shape.
 */
async function resolveAndValidatePublicHost(host: string, allowPrivateHost?: boolean): Promise<string> {
  const clean = host.trim().replace(/^\[|\]$/g, '')
  if (allowPrivateHost) return clean
  if (isPrivateHost(clean))
    throw new Error(`Disallowed private or loopback host: "${host}"`)
  if (Net.isIP(clean) !== 0)
    return clean

  const records = await dnsLookup(clean, { all: true })
  if (!records || records.length === 0)
    throw new Error(`Could not resolve host: "${host}"`)

  for (const record of records) {
    if (isPrivateHost(record.address))
      throw new Error(`Host "${host}" resolved to disallowed private IP: ${record.address}`)
  }

  return records[0]!.address
}

async function readResponseTextBounded(res: Response, maxBytes: number): Promise<string> {
  const cl = Number(res.headers.get('content-length'))

  if (Number.isFinite(cl) && cl > maxBytes) {
    void res.body?.cancel().catch(() => {})
    throw new Error(`RDAP response exceeds maximum size (${maxBytes} bytes)`)
  }

  if (!res.body)
    return ''

  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue

      total += value.byteLength

      if (total > maxBytes) {
        void reader.cancel().catch(() => {})
        throw new Error(`RDAP response exceeds maximum size (${maxBytes} bytes)`)
      }

      chunks.push(value)
    }
  }
  finally {
    reader.releaseLock()
  }

  const combined = new Uint8Array(total)
  let offset = 0

  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }

  return new TextDecoder().decode(combined)
}

// eslint-disable-next-line pickier/no-unused-vars
export async function rdapLookup(domain: string, options: RdapLookupOptions & { parse: false }): Promise<WhoIsRawResponse>
// eslint-disable-next-line pickier/no-unused-vars
export async function rdapLookup(domain: string, options?: RdapLookupOptions): Promise<WhoIsResponse>
export async function rdapLookup(
  domain: string,
  options?: RdapLookupOptions,
): Promise<WhoIsResponse> {
  assertSafeWhoisQueryToken(domain, 'domain')
  const base = options?.endpoint ?? DEFAULT_RDAP_BASE_URL
  const normalizedBase = base.endsWith('/') ? base : `${base}/`
  let currentUrl = new URL(encodeURIComponent(domain.trim().toLowerCase()), normalizedBase)

  const validateRdapUrl = async (url: URL): Promise<void> => {
    if (url.protocol !== 'https:' && !(options?.allowPrivateHost && url.protocol === 'http:'))
      throw new Error(`RDAP endpoint must use HTTPS: ${url.href}`)

    if (!options?.allowPrivateHost) {
      if (isPrivateHost(url.hostname))
        throw new Error(`Disallowed private or loopback RDAP host: "${url.hostname}"`)

      await resolveAndValidatePublicHost(url.hostname, false)
    }
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
  let res: Response | undefined

  for (let hop = 0; hop <= MAX_RDAP_REDIRECTS; hop++) {
    await validateRdapUrl(currentUrl)
    res = await fetch(currentUrl.href, {
      headers: { Accept: 'application/rdap+json, application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location')
      void res.body?.cancel().catch(() => {})
      if (!location)
        throw new Error(`RDAP redirect (${res.status}) missing Location header`)
      if (hop === MAX_RDAP_REDIRECTS)
        throw new Error(`RDAP lookup exceeded maximum redirects (${MAX_RDAP_REDIRECTS})`)

      currentUrl = new URL(location, currentUrl)
      continue
    }
    break
  }

  if (!res || !res.ok)
    throw new Error(`RDAP lookup failed with HTTP ${res?.status ?? 'unknown'}`)

  const rawText = await readResponseTextBounded(res, MAX_RDAP_RESPONSE_BYTES)

  if (options?.parse === false) {
    return {
      _raw: rawText,
      parsedData: null,
    }
  }

  let rawParsed: unknown

  try {
    rawParsed = JSON.parse(rawText)
  }
  catch {
    return {
      _raw: rawText,
      parsedData: null,
    }
  }

  const data = (rawParsed && typeof rawParsed === 'object' ? rawParsed : {}) as {
    ldhName?: unknown
    status?: unknown[]
    events?: Array<{ eventAction?: string, eventDate?: string }>
    entities?: Array<{ roles?: unknown[], vcardArray?: [string, unknown[]] }>
  }

  const events: Array<{ eventAction?: string, eventDate?: string }> = Array.isArray(data.events) ? data.events : []
  const findEvent = (action: string): string =>
    events.find(e => e.eventAction?.toLowerCase() === action)?.eventDate ?? ''

  let registrar = ''
  const entities = Array.isArray(data.entities) ? data.entities : []
  const registrarEntity = entities.find(e => Array.isArray(e.roles) && e.roles.includes('registrar'))

  if (registrarEntity && Array.isArray(registrarEntity.vcardArray?.[1])) {
    const fnEntry = registrarEntity.vcardArray[1].find((entry): entry is unknown[] => Array.isArray(entry) && entry[0] === 'fn')
    if (fnEntry && typeof fnEntry[3] === 'string')
      registrar = fnEntry[3]
  }

  return {
    _raw: rawText,
    parsedData: {
      'Domain Name': typeof data.ldhName === 'string' ? data.ldhName : domain,
      'Creation Date': findEvent('registration'),
      'Updated Date': findEvent('last changed'),
      'Registry Expiry Date': findEvent('expiration'),
      'Domain Status': Array.isArray(data.status) ? data.status.filter((s: unknown) => typeof s === 'string') : [],
      'Registrar': registrar,
    },
  }
}

/**
 * The whois server named in an IANA TLD record, or `''` when there is none.
 *
 * Split out of {@link findWhoIsServer} so the parsing can be tested without
 * reaching IANA over the network. It was inlined, so the only coverage it had
 * was a test that made a live request - which turned this repository's CI red
 * whenever IANA was slow, with `Expected: > 0` as the whole explanation.
 *
 * IANA's response is a plain-text record with one `field: value` per line. The
 * pattern is anchored to the start of a line: `whois:` also appears inside the
 * prose of some records ("...contact the whois: server..."), and an unanchored
 * match picked the first of those instead of the field.
 *
 * @example
 * ```ts
 * parseIanaWhoisServer('domain: app\nwhois: whois.nic.google\n') // 'whois.nic.google'
 * parseIanaWhoisServer('domain: example\n')                      // ''
 * ```
 */
export function parseIanaWhoisServer(body: string): string {
  // Spaces and tabs only between the field and its value. A TLD with no whois
  // server (RDAP only, like .dev) has an empty `whois:` line, and `\s+` ran
  // over the line break into the next field, so it answered "status:".
  return body.match(/^whois:[ \t]+(\S+)/m)?.[1] ?? ''
}

/**
 * Get whois server of the tld from servers list
 *
 * @param tld TLD of the domain
 * @returns WhoIs server which hosts the information for the domains of the TLD
 */
export function getWhoIsServer(tld: keyof typeof SERVERS): string | undefined {
  if (tld === 'com')
    return 'whois.verisign-grs.com'

  return SERVERS[tld]
}

/**
 * Extract TLD from domain name.
 * If the TLD is in whois-servers.json file, then the TLD is returned.
 * If TLD is not found within the file, then determined by taking the last element after splitting the domain name from '.'
 *
 * @param domain Domain name
 * @returns TLD
 */
export function getTLD(domain: string): keyof typeof SERVERS {
  const normalized = domain.trim().replace(/\.+$/, '').toLowerCase()
  const domainParts = normalized.split('.')
  // Match longest multi-label suffix in SERVERS first (e.g. `jpn.com` before `com`).
  for (let i = 1; i < domainParts.length; i++) {
    const possibleTLD = domainParts.slice(i).join('.') as keyof typeof SERVERS
    if (SERVERS[possibleTLD]) {
      return possibleTLD
    }
  }
  // If no match found in SERVERS, return the last part
  return domainParts[domainParts.length - 1] as keyof typeof SERVERS
}

// get whois query parameters if exist on parameters.json for whois server
export function getParameters(server: string): string | undefined {
  return (PARAMETERS as { [key: string]: string })[server]
}

/**
 * Parse collected raw WhoIs data
 *
 * @class
 */
export class WhoIsParser {
  /**
   * Iterated through the complete text and returns extracted values
   *
   * @param rawData raw text from WhoIs server
   * @param outputData Data which needs to be extracted from the raw text (key/value pairs). Keys are used to extract from raw text and values are filled.
   * @returns Filled {@link outputData}
   */
  private static iterParse<T extends Record<string, unknown>>(rawData: string, outputData: T): T {
    const target = outputData as Record<string, unknown>
    const fields = new Map(Object.keys(target).map(key => [key.toLowerCase(), key]))
    const assign = (field: string, value: string): void => {
      const current = target[field]
      if (Array.isArray(current))
        current.push(value)
      else
        target[field] = value
    }

    // A key whose value is on the following line (`Registrar:` with the name
    // under it), as some registries print it.
    let pending: string | null = null
    let listIndent = 0

    // A line at a time, the field being everything before its first colon and
    // the value everything after. It used to read a character at a time and
    // drop every colon it met, so `2024-08-14T07:01:34Z` came back as
    // `2024-08-14T070134Z`, which no date parser reads, and a status's
    // `https://icann.org/...` as `https//icann.org/...`.
    for (const rawLine of rawData.split(/\r\n?|\n/)) {
      const line = rawLine.trim()
      if (line.startsWith('>>>') || /^Record maintained by\b/i.test(line))
        break

      if (!line) {
        if (listIndent)
          pending = null
        continue
      }

      const colon = line.indexOf(':')
      const label = colon === -1 ? '' : line.slice(0, colon).trim()
      const field = Object.hasOwn(outputData, label) ? label : fields.get(label.toLowerCase())

      if (colon !== -1 && field !== undefined) {
        const value = line.slice(colon + 1).trim()

        if (value) {
          assign(field, value)
          pending = null
        }
        else {
          pending = field
          listIndent = 0
        }
        continue
      }

      if (pending !== null) {
        // Unrequested labels still delimit fields. A continuation may itself
        // contain a colon, as in a URL or timestamp.
        const indent = rawLine.length - rawLine.trimStart().length

        if (/^[a-z][\w .-]*:(?:\s|$)/i.test(line) || (listIndent && indent !== listIndent)) {
          pending = null
          continue
        }

        assign(pending, line)
        if (indent && Array.isArray(outputData[pending]))
          listIndent = indent
        else
          pending = null
      }
    }

    return outputData
  }

  /**
   * Parse the raw WhoIs text and returns extracted values
   *
   * @param rawData raw text from WhoIs server
   * @param outputData Data which needs to be extracted from the raw text (key/value pairs). Keys are used to extract from raw text and values are filled.
   * @returns Filled {@link outputData}
   */
  public static parseData(rawData: string, outputData: null | undefined): WhoIsDefaultParsedData
  public static parseData<T extends Record<string, unknown>>(rawData: string, outputData: T): T
  public static parseData(rawData: string, outputData?: Record<string, unknown> | null): Record<string, unknown>
  public static parseData(rawData: string, outputData?: Record<string, unknown> | null): Record<string, unknown> {
    const target: Record<string, unknown> = outputData ?? {
      'Domain Name': '',
      'Creation Date': '',
      'Updated Date': '',
      'Registry Expiry Date': '',
      'Domain Status': [],
      'Registrar': '',
    }

    return WhoIsParser.iterParse(rawData, target)
  }
}

/**
 * Connects to the provided {@link server}:{@link port} through TCP (through a proxy if a proxy is given), run the WhoIs query and returns the response
 *
 * @param domain Domain name
 * @param queryOptions Query options which can be used with the specific WhoIs server to get the complete response
 * @param server WhoIs server
 * @param port WhoIs server port
 * @param encoding Encoding used by the WhoIs server
 * @param proxy {@link ProxyData}
 * @returns The {string} WhoIs response for the query. Empty string is returned for errors
 */
const MAX_WHOIS_RESPONSE_BYTES = 1024 * 1024 // 1 MiB

function assertSafeWhoisQueryToken(value: string, label: string): void {
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F]/.test(value))
    throw new Error(`Invalid WHOIS ${label}: control characters are not allowed`)
}

export async function tcpWhois(
  domain: string,
  queryOptions: string,
  server: string,
  port: number,
  encoding: string,
  proxy: ProxyData | null,
  targetOptions?: TcpWhoisOptions,
): Promise<string> {
  assertSafeWhoisQueryToken(domain, 'domain')
  assertSafeWhoisQueryToken(queryOptions, 'query options')
  validateWhoisTarget(server, port, targetOptions)

  const decoder = new TextDecoder(encoding)
  const encoder = new TextEncoder()
  const wirePayload = queryOptions !== '' ? `${queryOptions} ${domain}\r\n` : `${domain}\r\n`
  const timeoutMs = targetOptions?.timeoutMs ?? 30_000

  const readAllFromSocket = (
    socket: Net.Socket,
    resolve: (value: string) => void,
    reject: (reason?: unknown) => void,
  ): void => {
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    let settled = false

    const finish = (err?: unknown): void => {
      if (settled) return

      settled = true
      socket.destroy()

      if (err) {
        reject(err)
        return
      }

      const combined = new Uint8Array(totalBytes)
      let offset = 0

      for (const chunk of chunks) {
        combined.set(chunk, offset)
        offset += chunk.byteLength
      }

      resolve(decoder.decode(combined))
    }

    socket.setTimeout(timeoutMs)

    socket.on('data', (data) => {
      const bytes = typeof data === 'string'
        ? encoder.encode(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      totalBytes += bytes.byteLength

      if (totalBytes > MAX_WHOIS_RESPONSE_BYTES) {
        finish(new Error(`WHOIS response from ${server}:${port} exceeded ${MAX_WHOIS_RESPONSE_BYTES} bytes`))
        return
      }

      chunks.push(bytes)
    })

    socket.on('end', () => finish())
    socket.on('close', () => finish())
    socket.on('error', error => finish(error))
    socket.on('timeout', () => finish(new Error(`WHOIS request to ${server}:${port} timed out after ${timeoutMs}ms`)))
  }

  if (!proxy) {
    const socket = new Net.Socket()
    return new Promise((resolve, reject) => {
      try {
        readAllFromSocket(socket, resolve, reject)
        void resolveAndValidatePublicHost(server, targetOptions?.allowPrivateHost)
          .then((resolvedIp) => {
            socket.connect({ port, host: resolvedIp }, () => {
              socket.write(encoder.encode(wirePayload))
            })
          })
          .catch((err) => {
            socket.destroy()
            reject(err)
          })
      }
      catch (e) {
        socket.destroy()
        reject(e)
      }
    })
  }

  const options: SocksClientOptions = {
    proxy: {
      host: proxy.ip,
      port: proxy.port,
      type: proxy.type === ProxyType.SOCKS5 ? 5 : 4,
    },

    command: 'connect',

    destination: {
      host: server,
      port,
    },

    timeout: timeoutMs,
  }

  if (proxy.username && proxy.password) {
    options.proxy.userId = proxy.username
    options.proxy.password = proxy.password
  }

  return new Promise((resolve, reject) => {
    SocksClient.createConnection(options, (err, info) => {
      if (err) {
        reject(err)
      }
      else {
        if (!info?.socket) {
          reject(new Error('No socket info received!'))
          return
        }

        readAllFromSocket(info.socket, resolve, reject)
        info.socket.write(encoder.encode(wirePayload))
        info.socket.resume()
      }
    })
  })
}

/**
 * Collect WhoIs data for the mentioned {@link domain}. Parse the received response if {@link parse} is true, accordingly.
 *
 * @param domain Domain name
 * @param parse Whether the raw text needs to be parsed/formatted or not
 * @param options {@link WhoIsOptions}
 * @returns {@link WhoIsResponse} Returns a {@link WhoIsResponse} object which contains the raw text and parsed data (if parse is true)
 */
// eslint-disable-next-line pickier/no-unused-vars
export async function whois(domain: string, parse?: false, options?: WhoIsOptions | null): Promise<WhoIsRawResponse>
// eslint-disable-next-line pickier/no-unused-vars
export async function whois<TParsed extends Record<string, unknown>>(domain: string, parse: true, options: WhoIsOptions<TParsed> & { parseData: TParsed }): Promise<WhoIsResponse<TParsed>>
// eslint-disable-next-line pickier/no-unused-vars
export async function whois(domain: string, parse: boolean, options?: WhoIsOptions | null): Promise<WhoIsResponse>
export async function whois(
  domain: string,
  parse = false,
  options: WhoIsOptions | null = null,
): Promise<WhoIsResponse> {
  assertSafeWhoisQueryToken(domain, 'domain')
  let tld: string
  let port = 43
  let server = ''
  let proxy: ProxyData | null
  let encoding = 'utf-8'

  if (!options) {
    tld = getTLD(domain)
    proxy = null
  }
  else {
    tld = options.tld ? options.tld : getTLD(domain)
    encoding = options.encoding ? options.encoding : 'utf-8'
    proxy = options.proxy ? options.proxy : null
    server = options.server ? options.server : ''
    port = options.serverPort ? options.serverPort : 43
  }

  if (server === '') {
    let serverData = getWhoIsServer(tld as keyof typeof SERVERS)

    if (!serverData) {
      log.debug(`No WhoIs server found for TLD: ${tld}! Attempting IANA WhoIs database for server!`)
      serverData = await findWhoIsServer(tld, options?.timeout ?? DEFAULT_FETCH_TIMEOUT_MS)

      if (!serverData) {
        if (options?.rdapFallback) {
          try {
            return await rdapLookup(domain, {
              endpoint: options.rdapEndpoint,
              timeoutMs: options.timeout,
              allowPrivateHost: options.allowPrivateHost,
              parse,
            })
          }
          catch (rdapErr) {
            log.debug(`RDAP fallback failed for ${domain}`, rdapErr)
          }
        }

        log.debug('WhoIs server could not be found!')
        return {
          _raw: '',
          parsedData: null,
        }
      }

      log.debug(`WhoIs server found for ${tld}: ${serverData}`)
    }

    server = serverData
  }

  const targetOptions = {
    allowCustomPort: options?.allowCustomPort,
    allowPrivateHost: options?.allowPrivateHost,
    timeoutMs: options?.timeout,
  }

  // Enforce SSRF & port-scan guard before attempting any network connection
  validateWhoisTarget(server, port, targetOptions)

  const maxHops = Math.max(0, options?.follow ?? DEFAULT_MAX_REFERRAL_HOPS)

  try {
    let currentServer = server
    let currentPort = port
    const visited = new Set<string>([currentServer.toLowerCase()])
    let rawData = ''

    for (let hop = 0; hop <= maxHops; hop++) {
      const qOptions = getParameters(currentServer)
      const queryOptions = qOptions || ''
      log.debug(`Attempting WHOIS lookup for ${domain} on server ${currentServer}`)
      let hopRaw: string

      try {
        hopRaw = await tcpWhois(domain, queryOptions, currentServer, currentPort, encoding, proxy, targetOptions)
      }
      catch (hopErr) {
        if (hop > 0 && rawData) {
          log.debug(`Referral WHOIS lookup on ${currentServer} failed; preserving prior response`, hopErr)
          break
        }

        throw hopErr
      }

      if (hopRaw)
        rawData = hopRaw

      if (hop >= maxHops || !hopRaw)
        break

      const referral = extractWhoisReferral(hopRaw)
      if (!referral || visited.has(referral.toLowerCase()))
        break

      try {
        validateWhoisTarget(referral, 43, targetOptions)
      }
      catch (refValidationErr) {
        log.debug(`Skipping unsafe WHOIS referral server ${referral}:`, refValidationErr)
        break
      }

      visited.add(referral.toLowerCase())
      currentServer = referral
      currentPort = 43
    }

    log.debug(`Raw WHOIS data received:`, rawData)

    if (!rawData && options?.rdapFallback) {
      return await rdapLookup(domain, {
        endpoint: options.rdapEndpoint,
        timeoutMs: options.timeout,
        allowPrivateHost: options.allowPrivateHost,
        parse,
      })
    }

    if (!parse) {
      return {
        _raw: rawData,
        parsedData: null,
      }
    }

    let outputData: Record<string, unknown> | null = null
    if (options?.parseData)
      outputData = shallowCopy(options.parseData)

    try {
      const parsedData = WhoIsParser.parseData(rawData, outputData) as WhoIsDefaultParsedData
      return {
        _raw: rawData,
        parsedData,
      }
    }
    catch (err) {
      console.error('Error in parsing WhoIs data!', err)
      return {
        _raw: rawData,
        parsedData: null,
      }
    }
  }
  catch (err: unknown) {
    log.debug(`Error in WHOIS lookup for ${domain} on server ${server}`, err)

    if (options?.rdapFallback) {
      try {
        return await rdapLookup(domain, {
          endpoint: options.rdapEndpoint,
          timeoutMs: options.timeout,
          allowPrivateHost: options.allowPrivateHost,
          parse,
        })
      }
      catch (rdapErr) {
        log.debug(`RDAP fallback failed for ${domain}`, rdapErr)
      }
    }

    return {
      _raw: '',
      parsedData: null,
    }
  }
}

// eslint-disable-next-line pickier/no-unused-vars
export function lookup<TParsed extends Record<string, unknown>>(domain: string, options: WhoIsOptions<TParsed> & { parseData: TParsed }): Promise<WhoIsResponse<TParsed>>
// eslint-disable-next-line pickier/no-unused-vars
export function lookup(domain: string, options?: WhoIsOptions | null): Promise<WhoIsResponse>

export function lookup(domain: string, options: WhoIsOptions | null = null): Promise<WhoIsResponse> {
  log.debug(`Lookup called for ${domain}`)
  return whois(domain, true, options)
}

/**
 * Collects (and parse/format if set to be true) for the provided {@link domains}. If {@link parallel} is set to be true, multiple threads will be used to batch process the domains according to {@link threads} mentioned.
 * If <i>options.parsedData</i> is mentioned, then it will be used to parse <b>all</b> the responses.
 * If a proxy is mentioned in {@link options}, then the proxy will be used to collect <b>all</b> the WhoIs data.
 *
 * @param domains Domains Names
 * @param parallel Whether data should be collected parallally or not
 * @param threads Batch size (for parallel processing)
 * @param parse Whether the raw text needs to be parsed/formatted or not
 * @param options {@link WhoIsOptions}
 * @returns Array of {@link WhoIsResponse} for all the domains. Order is not guaranteed
 */
// eslint-disable-next-line pickier/no-unused-vars
export async function batchWhois(domains: readonly string[], parallel?: boolean, threads?: number, parse?: false, options?: WhoIsOptions | null): Promise<WhoIsRawResponse[]>
// eslint-disable-next-line pickier/no-unused-vars
export async function batchWhois<TParsed extends Record<string, unknown>>(domains: readonly string[], parallel: boolean, threads: number, parse: true, options: WhoIsOptions<TParsed> & { parseData: TParsed }): Promise<WhoIsResponse<TParsed>[]>
// eslint-disable-next-line pickier/no-unused-vars
export async function batchWhois(domains: readonly string[], parallel?: boolean, threads?: number, parse?: boolean, options?: WhoIsOptions | null): Promise<WhoIsResponse[]>
export async function batchWhois(
  domains: readonly string[],
  parallel = false,
  threads = 1,
  parse = false,
  options: WhoIsOptions | null = null,
): Promise<WhoIsResponse[]> {
  let response: WhoIsResponse[] = []

  if (parallel) {
    const batchSize = Math.max(1, Math.min(domains.length || 1, Math.floor(Number.isFinite(threads) ? threads : 1)))

    for (let i = 0; i < domains.length; i += batchSize) {
      const batch = domains.slice(i, i + batchSize)
      // Accumulate batch results — the previous `response = await Promise.all(...)`
      // overwrote the array each iteration, so a 100-domain batch with
      // threads=10 returned only the last 10 entries instead of all 100.
      const batchResults = await Promise.all(
        batch.map(async (domain) => {
          return await whois(domain, parse, options)
        }),
      )
      response.push(...batchResults)
    }
  }
  else {
    for (let i = 0; i < domains.length; i++) {
      const res = await whois(domains[i] as string, parse, options)
      response.push(res)
    }
  }

  return response
}

export * from './constants'
export * from './types'

export { encodeIPv6, SocksClient } from './socks'
export type {
  SocksClientEstablishedEvent,
  SocksClientOptions,
  SocksCommand,
  SocksConnectCallback,
  SocksDestination,
  SocksProxy,
  SocksProxyType,
} from './socks'

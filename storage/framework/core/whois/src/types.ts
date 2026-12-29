/** Character encoding accepted for WHOIS TCP responses with literal autocomplete. */
// eslint-disable-next-line ts/no-empty-object-type
export type WhoIsEncoding = 'utf8' | 'utf-8' | 'ascii' | 'latin1' | 'binary' | (string & {})

/** Shape of a custom WHOIS extraction template passed via `WhoIsOptions.parseData`. */
export type WhoIsParseTemplate = Record<string, string | readonly string[]>

/** Default structured fields extracted when no custom `parseData` template is supplied. */
export interface WhoIsDefaultParsedData {
  'Domain Name': string
  'Creation Date': string
  'Updated Date': string
  'Registry Expiry Date': string
  'Domain Status': string[]
  'Registrar': string
  [key: string]: string | string[]
}

/** Generic key-value shape of parsed WHOIS data. */
export type WhoIsParsedData = Record<string, string | string[]>

/** Raw-only WHOIS response returned when `parse` is `false`. */
export interface WhoIsRawResponse {
  /**
   * Raw text response from WhoIs server
   */
  _raw: string
  /**
   * Always `null` when parsing is disabled.
   */
  parsedData: null
}

/**
 * Response returned from whois function. Contains the raw text from WhoIs server and parsed/fornatted WhoIs data (if parsed is true)
 *
 * @interface
 */
export interface WhoIsResponse<TParsed extends Record<string, unknown> = WhoIsDefaultParsedData> {
  /**
   * Raw text response from WhoIs server
   */
  _raw: string
  /**
   * Parsed/Formatted key-value pairs of the response (if parsed is true)
   */
  parsedData: TParsed | null
}

/**
 * Type of the proxy. Either SOCKS4 or SOCKS5
 * @enum
 */
export enum ProxyType {
  /**
   * SOCKS4 type of proxy
   */
  SOCKS4 = 0,
  /**
   * SOCKS5 type of proxy
   */
  SOCKS5 = 1,
}

/**
 * Proxy related data
 * @interface
 *
 */
export interface ProxyData {
  /**
   * Proxy IP
   */
  ip: string
  /**
   * Proxy port
   */
  port: number
  /**
   * Username to connect to the proxy
   */
  username?: string | null
  /**
   * Password to connect to the proxy
   */
  password?: string | null
  /**
   * {@link ProxyType}
   */
  type: ProxyType
}

/**
 * WhoIs options
 * @interface
 */
export interface WhoIsOptions<TParsed extends Record<string, unknown> = WhoIsParseTemplate | Record<string, unknown>> {
  /**
   * TLD of the domain. If the {@link tld} is not provided (or null), then it will be automatically determined as to the given domain name
   */
  tld?: string | null
  /**
   * The encoding type used for WhoIs server and response. By default UTF-8 is used.
   */
  encoding?: WhoIsEncoding | null

  /** {@link ProxyData} */
  proxy?: ProxyData | null
  /**
   * The WhoIs server to collect data from. If not provided, the server will automatically determined using the {@link tld}
   */
  server?: string | null
  /**
   * The port of the WhoIs server. By default, port 43 is used.
   */
  serverPort?: number | null
  /**
   * Which data needs to be extracted/parsed from the WhoIs response.
   * An object can be passed which contains keys of the fields of the WhoIs response.
   * A copy of the provided object will be returned with the values filled for the provided keys.
   *
   * The keys can have default value of empty string. However, if the WhoIs response has multiple values for the same field (eg: 'Domain Status'),
   * then all the values can be collected by providing a default value of an Array([]).
   *
   * Following example shows an object used to collect 'Domain Name', 'Domain Status' (multiple values) and 'Registrar' from WhoIs response
   *
   * @example {'Domain Name': '', 'Domain Status': [], 'Registrar': ''}
   */
  parseData?: TParsed | null
  /**
   * Maximum number of WHOIS server referrals to follow (default: 3). Set to 0 to disable.
   */
  follow?: number
  /**
   * Allow connecting to a custom port other than 43 (default: false, SSRF/port-scan guard).
   */
  allowCustomPort?: boolean
  /**
   * Allow connecting to private/loopback/link-local hosts (default: false, SSRF guard).
   */
  allowPrivateHost?: boolean
  /**
   * Fall back to HTTPS RDAP lookup when no WHOIS server is available or TCP WHOIS fails (default: false).
   */
  rdapFallback?: boolean
  /**
   * Optional RDAP base URL (default: 'https://rdap.org/domain/').
   */
  rdapEndpoint?: string
  /**
   * Optional timeout in milliseconds for network requests.
   */
  timeout?: number
}

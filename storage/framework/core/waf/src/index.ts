/**
 * `@stacksjs/waf`: zig-waf in process, for an app that is not behind rpx
 * (local development, serverless). On a box deploy rpx's dataplane runs the
 * same engine in front of the app; this is for the places it is not.
 *
 * One `Waf` compiles the rules once and inspects each request in its own
 * transaction: connection, request line and headers (phase 1), then the body
 * (phase 2). In `detection` mode a match is reported and nothing is refused;
 * in `blocking` mode the engine's enforced decision refuses the request.
 */

import type { ZigWafLibrary } from './ffi'
import type { WafHttpMethod, WafRuleSettings } from './rules'
import { bytes, CONFIG_SIZE, INTERVENTION_SIZE, Mode, openLibrary, Phase, ptr, Status, statusName } from './ffi'
import { findWafLibrary } from './library'
import { renderWafRules } from './rules'

export { findWafLibrary, libraryFileName } from './library'
export type { WafLibraryFileName, WafPlatform } from './library'
export { DEFAULT_ALLOWED_METHODS, escapeSecLang, normalizeBypassPath, renderWafRules } from './rules'
export type { RenderedRules, WafHttpMethod, WafParanoiaLevel, WafRuleSettings } from './rules'

export type WafMode = 'off' | 'detection' | 'blocking'

export type WafActiveMode = Exclude<WafMode, 'off'>

// eslint-disable-next-line ts/no-empty-object-type
export type WafProtocol = 'HTTP/1.0' | 'HTTP/1.1' | 'HTTP/2' | 'HTTP/2.0' | 'HTTP/3' | (string & {})

export interface BodyTruncationEvent {
  method: WafHttpMethod
  uri: string
  originalBodyBytes: number
  inspectedBodyBytes: number
}

export type WafRuleReader = (path: string) => string

export interface WafOptions extends WafRuleSettings {
  /** @default 'detection' */
  mode?: WafActiveMode
  /** Path to zig-waf's shared library; falls back to ZIG_WAF_LIBRARY. */
  library?: string
  maxHeaderCount?: number
  maxHeaderBytes?: number
  maxRequestTargetBytes?: number
  /**
   * Called when a request body exceeds `maxBodyBytes` in detection mode and is
   * truncated before inspection. Defaults to logging a warning via `console.warn`.
   */
  onBodyTruncated?: (event: BodyTruncationEvent) => void
  /** @internal Injectable FFI library implementation for unit testing without the native binary. */
  libraryImpl?: ZigWafLibrary
  /** @internal Injectable rule file reader for unit testing. */
  readRuleFile?: WafRuleReader
}

export interface WafRequest {
  method: WafHttpMethod
  /** Path and query, as sent: `/search?q=1`. */
  uri: string
  protocol?: WafProtocol
  headers: Iterable<readonly [string, string]>
  body?: string | Uint8Array
  /** The connection, as the engine's REMOTE_ADDR / SERVER_PORT rules see it. zig-waf refuses port 0. */
  clientAddress: string
  clientPort: number
  serverAddress: string
  serverPort: number
}

export type WafTruncationFields
  = | {
      /** True when the request body exceeded `maxBodyBytes` in detection mode and was truncated. */
      bodyTruncated: true
      /** Original body byte length when `bodyTruncated` is true. */
      originalBodyBytes: number
      /** Inspected body byte length when `bodyTruncated` is true. */
      inspectedBodyBytes: number
    }
    | {
      bodyTruncated?: false
      originalBodyBytes?: undefined
      inspectedBodyBytes?: undefined
    }

export type WafDecision = (
  | {
    /** A rule asked for a disruptive action. */
    matched: true
    /** The engine enforced it: always false in detection mode. */
    enforced: boolean
    /** The HTTP status the rule asked for, when it named one. */
    status?: number
    /** The rule that made the decision, e.g. 949110 for CRS's inbound anomaly score. */
    ruleId?: number
  }
  | {
    /** No rule matched. */
    matched: false
    /** Always false when no rule matched. */
    enforced: false
    status?: undefined
    ruleId?: undefined
  }
) & WafTruncationFields

function validateNonNegativeInt(name: string, value: number | undefined, fallback: number): number {
  const n = value ?? fallback
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0)
    throw new RangeError(`security.waf.${name} must be a non-negative integer, got ${String(value)}.`)

  return n
}

function validatePort(name: 'clientPort' | 'serverPort', value: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65_535)
    throw new RangeError(`WAF request ${name} must be an integer between 1 and 65535, got ${String(value)}.`)

  return value
}

function safePtr(buf: Uint8Array): ReturnType<typeof ptr> | null {
  return buf.length ? ptr(buf) : null
}

export class Waf {
  readonly mode: WafActiveMode
  readonly warnings: readonly string[]
  readonly maxBodyBytes: number
  private handle: bigint
  private readonly lib: ZigWafLibrary
  private readonly onBodyTruncated: (event: BodyTruncationEvent) => void

  constructor(options: WafOptions) {
    this.mode = options.mode ?? 'detection'
    this.maxBodyBytes = validateNonNegativeInt('maxBodyBytes', options.maxBodyBytes, 131_072)
    const maxRequestTargetBytes = validateNonNegativeInt('maxRequestTargetBytes', options.maxRequestTargetBytes, 8192)
    const maxHeaderCount = validateNonNegativeInt('maxHeaderCount', options.maxHeaderCount, 128)
    const maxHeaderBytes = validateNonNegativeInt('maxHeaderBytes', options.maxHeaderBytes, 65_536)
    this.onBodyTruncated = options.onBodyTruncated ?? ((event) => {
      console.warn(
        `[waf] request body truncated in detection mode for ${event.method} ${event.uri}: inspected ${event.inspectedBodyBytes} of ${event.originalBodyBytes} bytes`,
      )
    })
    this.lib = options.libraryImpl ?? openLibrary(findWafLibrary(options.library))

    const rules = renderWafRules(options, options.readRuleFile)
    this.warnings = rules.warnings

    const config = new DataView(new ArrayBuffer(CONFIG_SIZE))
    config.setUint32(0, CONFIG_SIZE, true)
    config.setUint32(4, 0x00010001, true)
    config.setUint32(8, this.mode === 'blocking' ? Mode.ENABLED : Mode.DETECTION_ONLY, true)
    const limits = [maxRequestTargetBytes, maxHeaderCount, maxHeaderBytes, this.maxBodyBytes, this.maxBodyBytes]
    limits.forEach((limit, index) => config.setBigUint64(16 + index * 8, BigInt(limit), true))

    const text = bytes(rules.text)
    const dataDir = bytes(rules.dataDir)
    const out = new BigUint64Array(1)
    const status = this.lib.zig_waf_create_with_rules_at(ptr(config.buffer), safePtr(text), text.length, safePtr(dataDir), dataDir.length, ptr(out))
    if (status !== Status.OK)
      throw new Error(`zig-waf refused the rules (${statusName(status)}). Run \`zig-waf validate\` on them for the line at fault.`)

    this.handle = out[0]!
  }

  inspect(request: WafRequest): WafDecision {
    if (!this.handle)
      throw new Error('This Waf has been closed.')

    const clientPort = validatePort('clientPort', request.clientPort)
    const serverPort = validatePort('serverPort', request.serverPort)

    const out = new BigUint64Array(1)
    this.check(this.lib.zig_waf_transaction_create(this.handle, ptr(out)), 'start a transaction')
    const tx = out[0]!

    try {
      const client = bytes(request.clientAddress)
      const server = bytes(request.serverAddress)
      this.check(this.lib.zig_waf_transaction_process_connection(tx, safePtr(client), client.length, clientPort, safePtr(server), server.length, serverPort), 'read the connection')

      const uri = bytes(request.uri)
      const method = bytes(request.method.toUpperCase())
      const protocol = bytes(request.protocol ?? 'HTTP/1.1')
      this.check(this.lib.zig_waf_transaction_process_uri(tx, safePtr(uri), uri.length, safePtr(method), method.length, safePtr(protocol), protocol.length), 'read the request line')

      for (const [name, value] of request.headers) {
        const n = bytes(name)
        const v = bytes(value)
        this.check(this.lib.zig_waf_transaction_add_request_header(tx, safePtr(n), n.length, safePtr(v), v.length), 'read a header')
      }

      this.check(this.lib.zig_waf_transaction_process_request_headers(tx), 'process the headers')
      this.check(this.lib.zig_waf_transaction_evaluate_phase(tx, Phase.REQUEST_HEADERS), 'evaluate the headers')

      const phase1Decision = this.decision(tx)
      // In blocking mode (or if enforced), short-circuit immediately on Phase 1 match.
      // In detection mode, continue into Phase 2 so body rules and truncation callbacks still run.
      if (phase1Decision.matched && (this.mode === 'blocking' || phase1Decision.enforced))
        return phase1Decision

      const body = request.body === undefined ? undefined : bytes(request.body)
      const bodyTruncated = Boolean(body && body.length > this.maxBodyBytes)
      if (bodyTruncated && this.mode === 'blocking')
        return { matched: true, enforced: true, status: 413 }

      if (bodyTruncated && body) {
        this.onBodyTruncated({
          method: request.method.toUpperCase(),
          uri: request.uri,
          originalBodyBytes: body.length,
          inspectedBodyBytes: this.maxBodyBytes,
        })
      }

      const toWrite = body ? Math.min(body.length, this.maxBodyBytes) : 0
      if (body && toWrite > 0)
        this.check(this.lib.zig_waf_transaction_write_request_body(tx, ptr(body), toWrite), 'read the body')
      this.check(this.lib.zig_waf_transaction_process_request_body(tx), 'process the body')
      this.check(this.lib.zig_waf_transaction_evaluate_phase(tx, Phase.REQUEST_BODY), 'evaluate the body')
      const phase2Decision = this.decision(tx)
      const result: WafDecision = phase2Decision.matched
        ? phase2Decision
        : phase1Decision.matched
          ? phase1Decision
          : phase2Decision

      if (bodyTruncated && body) {
        return {
          ...result,
          bodyTruncated: true,
          originalBodyBytes: body.length,
          inspectedBodyBytes: this.maxBodyBytes,
        }
      }

      return result
    }
    finally {
      this.lib.zig_waf_transaction_destroy(tx)
    }
  }

  close(): void {
    if (!this.handle)
      return

    this.check(this.lib.zig_waf_destroy(this.handle), 'close')
    this.handle = 0n
  }

  private decision(tx: bigint): WafDecision {
    const out = new DataView(new ArrayBuffer(INTERVENTION_SIZE))
    out.setUint32(0, INTERVENTION_SIZE, true)
    out.setUint32(4, 0x00010001, true)
    const status = this.lib.zig_waf_transaction_intervention(tx, ptr(out.buffer))
    if (status === Status.NOT_FOUND)
      return { matched: false, enforced: false }

    this.check(status, 'read the decision')

    const code = out.getUint16(12, true)
    return {
      matched: true,
      enforced: out.getUint8(14) === 1,
      status: code || undefined,
      ruleId: out.getUint8(15) === 1 ? out.getUint32(16, true) : undefined,
    }
  }

  private check(status: number, step: string): void {
    if (status !== Status.OK)
      throw new Error(`zig-waf could not ${step} (${statusName(status)}).`)
  }
}

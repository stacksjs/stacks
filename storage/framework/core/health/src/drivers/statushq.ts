/**
 * StatusHQ driver for `@stacksjs/health`.
 *
 * StatusHQ (https://statushq.org) monitors HTTP endpoints, routes synced by
 * `buddy hq:sync`, and cron/job heartbeats via `/ping/{token}`,
 * `/ping/{token}/start`, and `/ping/{token}/fail`.
 */

export const STATUSHQ_DEFAULT_URL = 'https://statushq.org'

export type StatusHqHeartbeatKind = 'ok' | 'start' | 'fail'

export interface StatusHqHeartbeatOptions {
  /** Which heartbeat signal to send. Defaults to `'ok'`. */
  kind?: StatusHqHeartbeatKind
  /** StatusHQ origin. Defaults to `STATUSHQ_URL` or `https://statushq.org`. */
  baseUrl?: string
  /** Optional short diagnostic message sent in the POST body. */
  message?: string
  /** Request timeout in milliseconds. Defaults to 10000. */
  timeoutMs?: number
  /** Custom fetch implementation for tests. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
}

export type StatusHqHeartbeatResult
  = | {
      ok: true
      url: string
      status: number
      error?: undefined
    }
    | {
      ok: false
      url: string
      status?: number
      error: string
    }

/**
 * Build the StatusHQ heartbeat ping URL for a monitor token.
 */
export function statusHqHeartbeatUrl(
  token: string,
  kind: StatusHqHeartbeatKind = 'ok',
  baseUrl?: string,
): string {
  const origin = (baseUrl || process.env.STATUSHQ_URL || STATUSHQ_DEFAULT_URL).replace(/\/+$/, '')
  const encoded = encodeURIComponent(token.trim())
  return kind === 'ok' ? `${origin}/ping/${encoded}` : `${origin}/ping/${encoded}/${kind}`
}

/**
 * Send a non-throwing heartbeat ping to StatusHQ.
 *
 * Returns `{ ok: false }` with an error reason rather than throwing so a
 * monitoring outage never interrupts a job or request.
 */
export async function pingStatusHqHeartbeat(
  token: string,
  options: StatusHqHeartbeatOptions = {},
): Promise<StatusHqHeartbeatResult> {
  const trimmed = token?.trim()
  if (!trimmed)
    return { ok: false, url: '', error: 'StatusHQ heartbeat token is empty.' }

  const url = statusHqHeartbeatUrl(trimmed, options.kind ?? 'ok', options.baseUrl)
  const send = options.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init))
  const timeoutMs = options.timeoutMs ?? 10_000

  try {
    const hasMessage = typeof options.message === 'string' && options.message.length > 0
    const response = await send(url, {
      method: hasMessage ? 'POST' : 'GET',
      ...(hasMessage
        ? {
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            body: options.message!.slice(0, 4096),
          }
        : {}),
      signal: AbortSignal.timeout(timeoutMs),
    })

    // Always cancel/drain the response body so the underlying keep-alive socket returns to the pool.
    try {
      await response.body?.cancel()
    }
    catch {
      // Ignore cancel errors
    }

    if (!response.ok)
      return { ok: false, url, status: response.status, error: `StatusHQ answered ${response.status}.` }

    return { ok: true, url, status: response.status }
  }
  catch (error) {
    return {
      ok: false,
      url,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

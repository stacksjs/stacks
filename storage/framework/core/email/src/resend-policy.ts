/**
 * Bun and Node name a connection that was never made in different ways. None
 * of these sent a byte of the request.
 */
const NOT_CONNECTED = new Set([
  'ConnectionRefused',
  'FailedToOpenSocket',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
])

/**
 * Whether a failed provider request can be repeated without risking a second
 * copy of the message: the provider turned it away for its rate (429), or the
 * request never reached it.
 *
 * A timeout, a dropped connection and a 5xx leave that open. The provider may
 * have accepted the message before the answer was lost, and these APIs take no
 * idempotency key, so repeating the request mails the recipient again.
 */
export function canResend(error: unknown): boolean {
  const failure = error as { status?: unknown, code?: unknown, cause?: { code?: unknown } } | null
  if (typeof failure?.status === 'number')
    return failure.status === 429

  return NOT_CONNECTED.has(String(failure?.code ?? '')) || NOT_CONNECTED.has(String(failure?.cause?.code ?? ''))
}

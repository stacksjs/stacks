/**
 * Whether an error from a payment provider says the request was turned down.
 *
 * A provider that answered with a 4xx refused it. Everything else - a timeout,
 * a dropped connection, a 5xx, an error nobody recognises - leaves open whether
 * the money moved. 408 and 409 are the 4xx that do too: a request that ran out
 * of time, and one still being worked on.
 */
export function wasRefusedByProvider(error: unknown): boolean {
  const e = error as { name?: string, status?: unknown, statusCode?: unknown } | null
  if (e?.name === 'PaymentUnsupportedError')
    return true
  const status = Number(e?.status ?? e?.statusCode)
  return status >= 400 && status < 500 && status !== 408 && status !== 409
}

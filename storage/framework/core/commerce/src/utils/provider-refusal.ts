/**
 * Whether an error from a payment provider says the request was turned down.
 *
 * A provider that answered with a 4xx refused it. Everything else - a timeout,
 * a dropped connection, a 5xx, an error nobody recognises - leaves open whether
 * the money moved. 408 and 409 are the 4xx that do too: a request that ran out
 * of time, and one still being worked on. So does a complaint about the
 * idempotency key, whatever its status: it means an earlier request used it.
 *
 * `repeated` says this request was made before and its answer lost. Turning
 * away the repeat over credentials, a rate limit or an unsupported operation
 * then says nothing about the first one.
 */
export function wasRefusedByProvider(error: unknown, options: { repeated?: boolean } = {}): boolean {
  const e = error as { name?: string, type?: unknown, rawType?: unknown, code?: unknown, driver?: unknown, status?: unknown, statusCode?: unknown } | null
  if (e?.name === 'PaymentUnsupportedError')
    return !options.repeated
  if (e?.type === 'StripeIdempotencyError' || e?.type === 'idempotency_error' || e?.rawType === 'idempotency_error')
    return false
  // Adyen: "request already processed or in progress".
  if (e?.driver === 'adyen' && String(e.code) === '704')
    return false

  const status = Number(e?.status ?? e?.statusCode)
  if (options.repeated && (status === 401 || status === 403 || status === 429))
    return false

  return status >= 400 && status < 500 && status !== 408 && status !== 409
}

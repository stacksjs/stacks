/** Default maximum sleep honored for upstream `Retry-After` headers (60s). */
export const DEFAULT_MAX_RETRY_AFTER_MS = 60_000

/** Parse HTTP Retry-After into a non-negative delay; malformed values have no deadline. */
export function retryAfterMilliseconds(
  value: string | null | undefined,
  now: number = Date.now(),
  maxMs?: number,
): number | null {
  const text = value?.trim()
  if (!text || !Number.isFinite(now)) return null

  const clamp = (ms: number): number => {
    if (maxMs !== undefined && Number.isFinite(maxMs) && maxMs >= 0)
      return Math.min(ms, Math.floor(maxMs))

    return ms
  }

  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const milliseconds = Number(text) * 1000
    return Number.isFinite(milliseconds) && milliseconds <= Number.MAX_SAFE_INTEGER ? clamp(Math.ceil(milliseconds)) : null
  }
  // Date.parse accepts bare numbers and partial dates which are not HTTP dates.
  if (!/^(?:[a-z]{3}, \d{2} [a-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT|[a-z]+, \d{2}-[a-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT|[a-z]{3} [a-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/i.test(text)) return null

  const deadline = Date.parse(text)
  return Number.isFinite(deadline) ? clamp(Math.max(0, deadline - now)) : null
}

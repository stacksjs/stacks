import type { TokenCreateOptions } from '@stacksjs/types'
import { clientAddress, getCurrentRequest } from '@stacksjs/router'

/**
 * Read the active request's IP + User-Agent for session fingerprinting.
 * Returns nulls when called outside a request scope.
 *
 * The previous implementation hardcoded both fields to `null`,
 * defeating hijack detection (a stolen sessionId from a coffee-shop
 * laptop is indistinguishable from the legitimate owner without
 * IP/UA fingerprints to compare against). See
 * stacksjs/stacks#1860 H-6.
 */
export function readRequestFingerprint(
  override?: { ip?: string | null, userAgent?: string | null },
): { ip: string | null, userAgent: string | null, inRequest?: boolean } {
  if (override) {
    return {
      ip: override.ip ?? null,
      userAgent: override.userAgent ?? null,
    }
  }
  const req = getCurrentRequest()
  if (!req) return { ip: null, userAgent: null, inRequest: false }

  // The address trusted proxies vouch for (`clientAddress()`). This read the
  // first `X-Forwarded-For` entry, which the client writes: whoever held a
  // stolen session id could name the owner's address and pass the IP check
  // that exists to stop them.
  const headers = req.headers
  const ip = clientAddress(req as Request)
  const userAgent = headers?.get?.('user-agent') || headers?.get?.('User-Agent') || null
  return { ip, userAgent, inRequest: true }
}

/**
 * A sign-in's token options, naming the browser and address of the request
 * that signs in, so the person can recognise the session on their list. What
 * the caller passes wins, `null` included; outside a request there is neither.
 */
export function signInTokenOptions(options?: TokenCreateOptions): TokenCreateOptions {
  const { ip, userAgent } = readRequestFingerprint()
  return {
    ...options,
    userAgent: options?.userAgent === undefined ? userAgent : options.userAgent,
    ipAddress: options?.ipAddress === undefined ? ip : options.ipAddress,
  }
}

import { Buffer } from 'node:buffer'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { canonicalSecurityJson } from './hash-chain'

/**
 * Expiring, scope-bound HMAC-SHA256 capability URLs & tokens.
 *
 * Ideal for sharing tightly scoped guest access without issuing full user
 * accounts: volunteer rescue pin maps, read-only police/insurer evidence links,
 * or single-day contractor gate views.
 */

export interface CapabilityClaims<TData = Record<string, unknown>> {
  v: 1
  scope: string
  resourceId: string
  issuedAt: number
  expiresAt: number
  data?: TData
}

export interface SignCapabilityTokenInput<TData = Record<string, unknown>> {
  scope: string
  resourceId: string
  ttlSeconds: number
  data?: TData
  now?: Date
}

export interface VerifyCapabilityTokenOptions {
  expectedScope?: string
  expectedResourceId?: string
  now?: Date
}

export type VerifyCapabilityTokenResult<TData = Record<string, unknown>> =
  | { valid: true, claims: CapabilityClaims<TData>, reason?: undefined }
  | { valid: false, reason: string, claims?: undefined }

export interface SignedCapabilityUrlResult {
  url: string
  token: string
}

export function signCapabilityToken<TData = Record<string, unknown>>(
  input: SignCapabilityTokenInput<TData>,
  secret: string,
): string {
  if (!secret || secret.length < 16)
    throw new Error('Capability token signing secret must be at least 16 characters.')

  const nowSec = Math.floor((input.now ?? new Date()).getTime() / 1000)
  const ttl = Math.max(30, Math.min(30 * 86_400, Math.floor(input.ttlSeconds)))
  const claims: CapabilityClaims<TData> = {
    v: 1,
    scope: input.scope,
    resourceId: input.resourceId,
    issuedAt: nowSec,
    expiresAt: nowSec + ttl,
    ...(input.data !== undefined ? { data: input.data } : {}),
  }

  const encoded = Buffer.from(canonicalSecurityJson(claims), 'utf8').toString('base64url')
  const sig = createHmac('sha256', secret).update(encoded, 'utf8').digest('base64url')
  return `${encoded}.${sig}`
}

export function verifyCapabilityToken<TData = Record<string, unknown>>(
  token: string,
  secret: string,
  options: VerifyCapabilityTokenOptions = {},
): VerifyCapabilityTokenResult<TData> {
  if (!token || !secret)
    return { valid: false, reason: 'Missing capability token or secret.' }

  const dot = token.indexOf('.')
  if (dot <= 0 || dot !== token.lastIndexOf('.'))
    return { valid: false, reason: 'Malformed capability token.' }

  const encoded = token.slice(0, dot)
  const sig = token.slice(dot + 1)
  const expectedSig = createHmac('sha256', secret).update(encoded, 'utf8').digest('base64url')

  const a = Buffer.from(sig, 'utf8')
  const b = Buffer.from(expectedSig, 'utf8')
  if (a.length !== b.length || !timingSafeEqual(a, b))
    return { valid: false, reason: 'Invalid capability token signature.' }

  let claims: CapabilityClaims<TData>

  try {
    claims = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as CapabilityClaims<TData>
  }
  catch {
    return { valid: false, reason: 'Corrupted capability token payload.' }
  }

  if (!claims || claims.v !== 1 || !claims.scope || !claims.resourceId)
    return { valid: false, reason: 'Incomplete capability claims.' }

  const nowSec = Math.floor((options.now ?? new Date()).getTime() / 1000)
  if (nowSec > claims.expiresAt)
    return { valid: false, reason: 'Capability link has expired.' }
  if (claims.issuedAt > nowSec + 60)
    return { valid: false, reason: 'Capability token issuedAt is in the future.' }

  if (options.expectedScope && claims.scope !== options.expectedScope)
    return { valid: false, reason: 'Capability token scope mismatch.' }
  if (options.expectedResourceId && claims.resourceId !== options.expectedResourceId)
    return { valid: false, reason: 'Capability token resource mismatch.' }

  return { valid: true, claims }
}

export function buildSignedCapabilityUrl<TData = Record<string, unknown>>(
  baseUrl: string,
  pathPrefix: string,
  input: SignCapabilityTokenInput<TData>,
  secret: string,
): SignedCapabilityUrlResult {
  const token = signCapabilityToken(input, secret)
  const origin = baseUrl.replace(/\/$/, '')
  const prefix = pathPrefix.startsWith('/') ? pathPrefix.replace(/\/$/, '') : `/${pathPrefix.replace(/\/$/, '')}`
  return { url: `${origin}${prefix}/${token}`, token }
}

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

export interface SignHttpMessageInput {
  method: string
  path: string
  body: string | Uint8Array
  keyId: string
  secret: string
  label?: string
  createdSec?: number
  expiresInSec?: number
}

export interface SignedHttpMessage {
  contentDigest: string
  signatureInput: string
  signature: string
  headers: Record<string, string>
}

export interface VerifyHttpMessageInput {
  method: string
  path: string
  body: string | Uint8Array
  headers: Record<string, string | undefined>
  secret: string
  nowSec?: number
  maxSkewSec?: number
}

export interface VerifyHttpMessageResult {
  valid: boolean
  reason?: string
  keyId?: string
  created?: number
  expires?: number
}

export function computeContentDigest(body: string | Uint8Array): string {
  const digest = createHash('sha256').update(body).digest('base64')
  return `sha-256=:${digest}:`
}

function buildSignatureBase(
  method: string,
  path: string,
  contentDigest: string,
  sigParams: string,
): string {
  return [
    `"@method": ${method.toUpperCase()}`,
    `"@path": ${path}`,
    `"content-digest": ${contentDigest}`,
    `"@signature-params": ${sigParams}`,
  ].join('\n')
}

export function signHttpMessage(input: SignHttpMessageInput): SignedHttpMessage {
  const label = input.label ?? 'sig1'
  const created = input.createdSec ?? Math.floor(Date.now() / 1000)
  const expires = created + (input.expiresInSec ?? 300)
  const contentDigest = computeContentDigest(input.body)
  const sigParams = `("@method" "@path" "content-digest");created=${created};expires=${expires};keyid="${input.keyId}";alg="hmac-sha256"`
  const signatureBase = buildSignatureBase(input.method, input.path, contentDigest, sigParams)
  const mac = createHmac('sha256', input.secret).update(signatureBase).digest('base64')
  const signatureInput = `${label}=${sigParams}`
  const signature = `${label}=:${mac}:`
  return {
    contentDigest,
    signatureInput,
    signature,
    headers: {
      'Content-Digest': contentDigest,
      'Signature-Input': signatureInput,
      'Signature': signature,
    },
  }
}

function lookupHeader(headers: Record<string, string | undefined>, name: string): string | undefined {
  const target = name.toLowerCase()

  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v
  }

  return undefined
}

export function verifyHttpMessage(input: VerifyHttpMessageInput): VerifyHttpMessageResult {
  const contentDigest = lookupHeader(input.headers, 'content-digest')
  const signatureInput = lookupHeader(input.headers, 'signature-input')
  const signature = lookupHeader(input.headers, 'signature')

  if (!contentDigest || !signatureInput || !signature) {
    return { valid: false, reason: 'missing_signature_headers' }
  }

  const expectedDigest = computeContentDigest(input.body)
  const digestBufA = Buffer.from(contentDigest, 'utf8')
  const digestBufB = Buffer.from(expectedDigest, 'utf8')
  if (digestBufA.length !== digestBufB.length || !timingSafeEqual(digestBufA, digestBufB)) {
    return { valid: false, reason: 'content_digest_mismatch' }
  }

  const inputMatch = /^([a-z0-9_-]+)=(\([^)]+\);.+)$/i.exec(signatureInput.trim())
  if (!inputMatch) {
    return { valid: false, reason: 'malformed_signature_input' }
  }

  const [, label, sigParams] = inputMatch

  const sigMatch = new RegExp(`^${label}=:([A-Za-z0-9+/=]+):$`).exec(signature.trim())
  if (!sigMatch) {
    return { valid: false, reason: 'malformed_signature_header' }
  }

  const createdMatch = /;created=(\d+)/.exec(sigParams!)
  const expiresMatch = /;expires=(\d+)/.exec(sigParams!)
  const keyIdMatch = /;keyid="([^"]+)"/.exec(sigParams!)
  if (!createdMatch || !expiresMatch || !keyIdMatch) {
    return { valid: false, reason: 'missing_signature_parameters' }
  }

  const created = Number(createdMatch[1])
  const expires = Number(expiresMatch[1])
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000)
  const skew = input.maxSkewSec ?? 30

  if (created > nowSec + skew) {
    return { valid: false, reason: 'signature_created_in_future', created, expires }
  }

  if (nowSec > expires + skew) {
    return { valid: false, reason: 'signature_expired', created, expires }
  }

  const signatureBase = buildSignatureBase(input.method, input.path, contentDigest, sigParams!)
  const expectedMac = createHmac('sha256', input.secret).update(signatureBase).digest('base64')
  const macA = Buffer.from(sigMatch[1]!, 'utf8')
  const macB = Buffer.from(expectedMac, 'utf8')
  if (macA.length !== macB.length || !timingSafeEqual(macA, macB)) {
    return { valid: false, reason: 'signature_mismatch', keyId: keyIdMatch[1], created, expires }
  }

  return {
    valid: true,
    keyId: keyIdMatch[1],
    created,
    expires,
  }
}

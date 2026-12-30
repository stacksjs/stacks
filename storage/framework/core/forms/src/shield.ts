import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * CommsShield: Zero-puzzle bot, disposable-email, hosting/proxy, and signup
 * protection engine for Stacks apps and CommsHQ.
 *
 * Capabilities:
 * - Site public key (`cs_pk_*`) and secret key (`cs_sk_*`) issuance & rotation
 * - Allowed hostname + subdomain validation
 * - Adaptive SHA-256 micro-Proof-of-Work challenge/verification (difficulty rises on noisy networks)
 * - Browser automation signal scoring, hosting/datacenter IP & residential proxy detection hooks
 * - Email address checks (disposable/temp-mail, free providers, no-MX)
 * - IP/CIDR/domain/email allowlist override
 * - Optional WebAuthn/Passkey or client-side pose/hand liveness + QR phone handoff step-up
 * - Single-use 5-minute HMAC-signed token redemption (`POST /shield/v1/verify`)
 */

export interface ShieldSitePolicy {
  publicKey: string
  secretKey: string
  allowedHostnames: readonly string[]
  blockHosting: boolean
  blockFreeEmail: boolean
  requireLiveness?: boolean
  livenessOnSuspicion?: boolean
  residentialProxyCamera?: boolean
  allowPasskeyStepup?: boolean
  allowlist?: readonly string[]
}

export interface ShieldChallenge {
  nonce: string
  difficulty: number
  issuedAt: number
  expiresAt: number
  signature: string
}

export interface ShieldSubmissionSignals {
  hostname: string
  ip: string
  email?: string
  challenge: ShieldChallenge
  powSolution: string
  /** Browser automation risk score 0..100 computed by the widget. */
  automationScore?: number
  isHostingIp?: boolean
  isResidentialProxy?: boolean
  isDisposableEmail?: boolean
  isFreeEmail?: boolean
  hasEmailMx?: boolean
  passkeyVerified?: boolean
  liveness?: {
    passed: boolean
    handCheck?: boolean
    phoneElsewhere?: boolean
  }
}

export interface ShieldEvaluation {
  passed: boolean
  verdict: 'pass' | 'challenge_stepup' | 'blocked'
  reasons: string[]
  token?: string
  expiresAt?: string
}

export interface ShieldTokenPayload {
  pk: string
  jti: string
  verdict: string
  reasons: string[]
  email?: string
  hostname: string
  iat: number
  exp: number
}

export function generateShieldSiteKeys(): { publicKey: string, secretKey: string } {
  return {
    publicKey: `cs_pk_${randomBytes(18).toString('base64url')}`,
    secretKey: `cs_sk_${randomBytes(24).toString('base64url')}`,
  }
}

export function hostnameAllowed(hostname: string, allowedHostnames: readonly string[]): boolean {
  const host = hostname.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '')
  if (!host) return false
  if (allowedHostnames.length === 0) return true

  return allowedHostnames.some((raw) => {
    const allowed = raw.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '')
    return Boolean(allowed) && (host === allowed || host.endsWith(`.${allowed}`))
  })
}

function ipMatchesRule(ip: string, rule: string): boolean {
  const cleanIp = ip.trim().replace(/^::ffff:/i, '')
  const cleanRule = rule.trim()
  if (cleanIp === cleanRule) return true

  const slash = cleanRule.indexOf('/')
  if (slash === -1) return false

  const toNum = (addr: string): number | null => {
    const parts = addr.split('.')
    if (parts.length !== 4) return null

    let out = 0

    for (const p of parts) {
      if (!/^\d{1,3}$/.test(p)) return null

      const n = Number(p)
      if (n < 0 || n > 255) return null

      out = ((out << 8) | n) >>> 0
    }

    return out
  }

  const bits = Number(cleanRule.slice(slash + 1))
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false

  const ipNum = toNum(cleanIp)
  const baseNum = toNum(cleanRule.slice(0, slash))
  if (ipNum === null || baseNum === null) return false
  if (bits === 0) return true

  const mask = (0xFFFFFFFF << (32 - bits)) >>> 0
  return (ipNum & mask) === (baseNum & mask)
}

export function matchesShieldAllowlist(
  allowlist: readonly string[] | undefined,
  ip: string,
  email?: string,
): boolean {
  if (!allowlist || allowlist.length === 0) return false

  const lowerEmail = email?.trim().toLowerCase()
  const emailDomain = lowerEmail?.includes('@') ? lowerEmail.split('@')[1] : undefined

  for (const raw of allowlist) {
    const entry = raw.trim().toLowerCase()
    if (!entry) continue
    if (ipMatchesRule(ip, entry)) return true
    if (lowerEmail && entry.includes('@') && lowerEmail === entry) return true

    if (emailDomain && !entry.includes('@') && !entry.includes('/') && (emailDomain === entry || emailDomain.endsWith(`.${entry}`))) {
      return true
    }
  }

  return false
}

/** Issue a short-lived signed adaptive PoW challenge (`difficulty` = leading zero hex nibbles, 2..5). */
export function issueShieldChallenge(
  secretKey: string,
  difficulty = 3,
  nowMs = Date.now(),
  ttlMs = 300_000,
): ShieldChallenge {
  const clamped = Math.max(1, Math.min(6, Math.floor(difficulty)))
  const nonce = randomBytes(16).toString('hex')
  const issuedAt = Math.floor(nowMs / 1000)
  const expiresAt = Math.floor((nowMs + ttlMs) / 1000)
  const signature = createHmac('sha256', secretKey).update(`${nonce}.${clamped}.${issuedAt}.${expiresAt}`).digest('hex')
  return { nonce, difficulty: clamped, issuedAt, expiresAt, signature }
}

export function verifyShieldPow(
  secretKey: string,
  challenge: ShieldChallenge,
  solution: string,
  nowMs = Date.now(),
): boolean {
  if (!challenge || !solution) return false
  if (Math.floor(nowMs / 1000) > challenge.expiresAt) return false

  const expectedSig = createHmac('sha256', secretKey)
    .update(`${challenge.nonce}.${challenge.difficulty}.${challenge.issuedAt}.${challenge.expiresAt}`)
    .digest('hex')
  if (expectedSig.length !== challenge.signature.length) return false
  if (!timingSafeEqual(Buffer.from(expectedSig), Buffer.from(challenge.signature))) return false

  const digest = createHash('sha256').update(`${challenge.nonce}:${solution}`).digest('hex')
  return digest.startsWith('0'.repeat(challenge.difficulty))
}

/** Solve a PoW challenge (useful for tests and non-browser CLI verification). */
export function solveShieldPow(nonce: string, difficulty: number): string {
  const prefix = '0'.repeat(difficulty)

  for (let i = 0; i < 10_000_000; i++) {
    const candidate = String(i)
    if (createHash('sha256').update(`${nonce}:${candidate}`).digest('hex').startsWith(prefix)) {
      return candidate
    }
  }

  throw new Error('Could not solve Shield PoW within iteration bound')
}

export function signShieldToken(payload: ShieldTokenPayload, secretKey: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const sig = createHmac('sha256', secretKey).update(encoded).digest('base64url')
  return `cst_${encoded}.${sig}`
}

export function verifyShieldToken(
  token: string,
  secretKey: string,
  nowMs = Date.now(),
): { valid: true, payload: ShieldTokenPayload } | { valid: false, reason: 'invalid_token' | 'expired_token' } {
  if (!token || !token.startsWith('cst_')) return { valid: false, reason: 'invalid_token' }
  const body = token.slice(4)
  const dot = body.lastIndexOf('.')
  if (dot <= 0) return { valid: false, reason: 'invalid_token' }
  const encoded = body.slice(0, dot)
  const sig = body.slice(dot + 1)
  const expected = createHmac('sha256', secretKey).update(encoded).digest('base64url')
  if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    return { valid: false, reason: 'invalid_token' }
  }
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as ShieldTokenPayload
    if (!payload.exp || Math.floor(nowMs / 1000) > payload.exp) {
      return { valid: false, reason: 'expired_token' }
    }

    return { valid: true, payload }
  }
  catch {
    return { valid: false, reason: 'invalid_token' }
  }
}

export function evaluateShieldSubmission(
  policy: ShieldSitePolicy,
  signals: ShieldSubmissionSignals,
  nowMs = Date.now(),
): ShieldEvaluation {
  if (!hostnameAllowed(signals.hostname, policy.allowedHostnames)) {
    return { passed: false, verdict: 'blocked', reasons: ['hostname_not_allowed'] }
  }

  if (!verifyShieldPow(policy.secretKey, signals.challenge, signals.powSolution, nowMs)) {
    return { passed: false, verdict: 'blocked', reasons: ['invalid_pow'] }
  }

  const reasons: string[] = []
  const allowlisted = matchesShieldAllowlist(policy.allowlist, signals.ip, signals.email)

  if (allowlisted && !signals.isResidentialProxy) {
    reasons.push('allowlisted')
  }
  else {
    if (signals.isDisposableEmail) return { passed: false, verdict: 'blocked', reasons: ['disposable_email'] }
    if (signals.hasEmailMx === false) return { passed: false, verdict: 'blocked', reasons: ['no_mx'] }
    if (policy.blockFreeEmail && signals.isFreeEmail) return { passed: false, verdict: 'blocked', reasons: ['free_email'] }
    if (policy.blockHosting && signals.isHostingIp) return { passed: false, verdict: 'blocked', reasons: ['hosting_ip'] }

    const score = signals.automationScore ?? 0

    if (signals.isResidentialProxy) {
      if (policy.residentialProxyCamera) {
        if (signals.liveness?.passed || (policy.allowPasskeyStepup && signals.passkeyVerified)) {
          reasons.push(signals.passkeyVerified ? 'passkey_verified' : 'liveness', 'residential_proxy')
        }
        else {
          return { passed: false, verdict: 'challenge_stepup', reasons: ['residential_proxy'] }
        }
      }
      else {
        return { passed: false, verdict: 'blocked', reasons: ['residential_proxy'] }
      }
    }
    else if (score >= 70) {
      if (policy.livenessOnSuspicion || policy.allowPasskeyStepup) {
        if (signals.liveness?.passed || (policy.allowPasskeyStepup && signals.passkeyVerified)) {
          reasons.push(signals.passkeyVerified ? 'passkey_verified' : 'liveness')
        }
        else {
          return { passed: false, verdict: 'challenge_stepup', reasons: ['automated_signals'] }
        }
      }
      else {
        return { passed: false, verdict: 'blocked', reasons: ['automated_signals'] }
      }
    }
    else if (score >= 35) {
      reasons.push('noisy_network')
    }
  }

  if (policy.requireLiveness && !reasons.includes('liveness') && !reasons.includes('passkey_verified')) {
    if (signals.liveness?.passed) {
      reasons.push('liveness')
    }
    else if (policy.allowPasskeyStepup && signals.passkeyVerified) {
      reasons.push('passkey_verified')
    }
    else {
      return { passed: false, verdict: 'challenge_stepup', reasons: ['liveness_required'] }
    }
  }

  if (signals.liveness?.passed) {
    if (signals.liveness.handCheck) reasons.push('hand_check')
    if (signals.liveness.phoneElsewhere) reasons.push('phone_elsewhere')
  }

  const iat = Math.floor(nowMs / 1000)
  const exp = iat + 300
  const token = signShieldToken({
    pk: policy.publicKey,
    jti: randomBytes(12).toString('hex'),
    verdict: 'pass',
    reasons,
    ...(signals.email ? { email: signals.email.trim().toLowerCase() } : {}),
    hostname: signals.hostname.trim().toLowerCase(),
    iat,
    exp,
  }, policy.secretKey)

  return {
    passed: true,
    verdict: 'pass',
    reasons,
    token,
    expiresAt: new Date(exp * 1000).toISOString(),
  }
}

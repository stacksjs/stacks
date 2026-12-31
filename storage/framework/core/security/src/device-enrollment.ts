import type { SqliteKvStore } from './sqlite-store'
import { Buffer } from 'node:buffer'
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from 'node:crypto'

/**
 * Zero-Trust Edge / IoT Hardware Enrollment & Key Rotation Manager.
 *
 * Replaces static shared secrets with:
 * 1. Short-lived single-use bootstrap tokens (`of_boot_...` / `stx_boot_...`).
 * 2. Device-signed Ed25519 challenge-response proof of possession.
 * 3. SHA-256 SPKI public-key fingerprint pinning in SQLite.
 * 4. Dual-key rotation grace windows and instant revocation.
 */

export interface DeviceBootstrapToken {
  token: string
  tokenHash: string
  tenantId: string
  deviceClass: string
  label: string
  expiresAt: string
}

export interface EnrolledDeviceRecord {
  deviceId: string
  tenantId: string
  deviceClass: string
  label: string
  status: 'active' | 'revoked'
  publicKeyPem: string
  fingerprintSha256: string
  previousPublicKeyPem: string | null
  previousKeyGraceUntil: string | null
  enrolledAt: string
  rotatedAt: string | null
  revokedAt: string | null
}

export function computePublicKeyFingerprint(publicKeyPem: string): string {
  const der = createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' })
  return createHash('sha256').update(der).digest('hex')
}

export function signEnrollmentChallenge(
  bootstrapToken: string,
  deviceId: string,
  privateKeyPem: string,
): string {
  const message = Buffer.from(`stacks-device-enroll:v1:${bootstrapToken}:${deviceId}`, 'utf8')
  const key = createPrivateKey(privateKeyPem)
  return sign(null, message, key).toString('base64url')
}

export function signDevicePayload(payload: string, privateKeyPem: string): string {
  const key = createPrivateKey(privateKeyPem)
  return sign(null, Buffer.from(payload, 'utf8'), key).toString('base64url')
}

export function createDeviceEnrollmentManager(
  kv: SqliteKvStore,
  options: { tokenPrefix?: string, namespacePrefix?: string } = {},
) {
  const tokenPrefix = options.tokenPrefix ?? 'stx_boot_'
  const nsPrefix = options.namespacePrefix ?? 'device_enroll'
  const bootNs = `${nsPrefix}:boot`
  const devNs = `${nsPrefix}:dev`

  return {
    issueBootstrapToken(
      tenantId: string | number,
      deviceClass: string,
      label: string,
      ttlSeconds: number = 900,
      nowMs: number = Date.now(),
    ): DeviceBootstrapToken {
      const ttl = Math.max(60, Math.min(3600, Math.floor(ttlSeconds)))
      const token = `${tokenPrefix}${randomBytes(24).toString('base64url')}`
      const tokenHash = createHash('sha256').update(token).digest('hex')
      const expiresAt = new Date(nowMs + ttl * 1000).toISOString()
      const stored = {
        tokenHash,
        tenantId: String(tenantId),
        deviceClass: deviceClass.trim().slice(0, 64) || 'edge_node',
        label: label.trim().slice(0, 120) || 'Edge Device',
        expiresAt,
      }
      kv.set(bootNs, tokenHash, stored, ttl, nowMs)
      return { token, ...stored }
    },

    enrollDevice(
      input: {
        bootstrapToken: string
        deviceId: string
        publicKeyPem: string
        challengeSignatureBase64Url: string
      },
      nowMs: number = Date.now(),
    ): { ok: true, device: EnrolledDeviceRecord } | { ok: false, reason: string } {
      const deviceId = input.deviceId.trim()
      if (!/^[a-zA-Z0-9._:-]{3,80}$/.test(deviceId))
        return { ok: false, reason: 'invalid_device_id' }

      const tokenHash = createHash('sha256').update(input.bootstrapToken.trim()).digest('hex')
      const boot = kv.get<{
        tokenHash: string
        tenantId: string
        deviceClass: string
        label: string
        expiresAt: string
      }>(bootNs, tokenHash, nowMs)

      if (!boot)
        return { ok: false, reason: 'invalid_or_expired_bootstrap_token' }

      let fingerprint: string
      try {
        const pub = createPublicKey(input.publicKeyPem)
        const challenge = Buffer.from(`stacks-device-enroll:v1:${input.bootstrapToken.trim()}:${deviceId}`, 'utf8')
        const sig = Buffer.from(input.challengeSignatureBase64Url, 'base64url')
        if (!verify(null, challenge, pub, sig))
          return { ok: false, reason: 'invalid_csr_signature' }

        fingerprint = computePublicKeyFingerprint(input.publicKeyPem)
      }
      catch {
        return { ok: false, reason: 'invalid_public_key_or_signature' }
      }

      // Single-use bootstrap token consumption.
      kv.delete(bootNs, tokenHash)

      const record: EnrolledDeviceRecord = {
        deviceId,
        tenantId: boot.tenantId,
        deviceClass: boot.deviceClass,
        label: boot.label,
        status: 'active',
        publicKeyPem: input.publicKeyPem,
        fingerprintSha256: fingerprint,
        previousPublicKeyPem: null,
        previousKeyGraceUntil: null,
        enrolledAt: new Date(nowMs).toISOString(),
        rotatedAt: null,
        revokedAt: null,
      }
      kv.set(devNs, deviceId, record, null, nowMs)
      return { ok: true, device: record }
    },

    rotateDeviceKey(
      deviceId: string,
      newPublicKeyPem: string,
      graceSeconds: number = 3600,
      nowMs: number = Date.now(),
    ): { ok: true, device: EnrolledDeviceRecord } | { ok: false, reason: string } {
      const current = kv.get<EnrolledDeviceRecord>(devNs, deviceId, nowMs)
      if (!current)
        return { ok: false, reason: 'device_not_found' }
      if (current.status !== 'active')
        return { ok: false, reason: 'device_revoked' }

      let fingerprint: string
      try {
        fingerprint = computePublicKeyFingerprint(newPublicKeyPem)
      }
      catch {
        return { ok: false, reason: 'invalid_public_key' }
      }

      const grace = Math.max(0, Math.min(86_400, Math.floor(graceSeconds)))
      const updated: EnrolledDeviceRecord = {
        ...current,
        previousPublicKeyPem: grace > 0 ? current.publicKeyPem : null,
        previousKeyGraceUntil: grace > 0 ? new Date(nowMs + grace * 1000).toISOString() : null,
        publicKeyPem: newPublicKeyPem,
        fingerprintSha256: fingerprint,
        rotatedAt: new Date(nowMs).toISOString(),
      }
      kv.set(devNs, deviceId, updated, null, nowMs)
      return { ok: true, device: updated }
    },

    verifyDeviceSignature(
      deviceId: string,
      payload: string,
      signatureBase64Url: string,
      nowMs: number = Date.now(),
    ): { valid: boolean, usedGraceKey?: boolean, reason?: string, device?: EnrolledDeviceRecord } {
      const record = kv.get<EnrolledDeviceRecord>(devNs, deviceId, nowMs)
      if (!record)
        return { valid: false, reason: 'device_not_found' }
      if (record.status !== 'active')
        return { valid: false, reason: 'device_revoked' }

      try {
        const buf = Buffer.from(payload, 'utf8')
        const sig = Buffer.from(signatureBase64Url, 'base64url')
        if (verify(null, buf, createPublicKey(record.publicKeyPem), sig))
          return { valid: true, usedGraceKey: false, device: record }

        if (
          record.previousPublicKeyPem
          && record.previousKeyGraceUntil
          && Date.parse(record.previousKeyGraceUntil) > nowMs
          && verify(null, buf, createPublicKey(record.previousPublicKeyPem), sig)
        ) {
          return { valid: true, usedGraceKey: true, device: record }
        }

        return { valid: false, reason: 'signature_mismatch' }
      }
      catch {
        return { valid: false, reason: 'verification_error' }
      }
    },

    revokeDevice(deviceId: string, nowMs: number = Date.now()): boolean {
      const current = kv.get<EnrolledDeviceRecord>(devNs, deviceId, nowMs)
      if (!current)
        return false
      kv.set(devNs, deviceId, {
        ...current,
        status: 'revoked',
        previousPublicKeyPem: null,
        previousKeyGraceUntil: null,
        revokedAt: new Date(nowMs).toISOString(),
      } satisfies EnrolledDeviceRecord, null, nowMs)
      return true
    },

    listDevices(tenantId: string | number, nowMs: number = Date.now()): EnrolledDeviceRecord[] {
      const tid = String(tenantId)
      return kv.list<EnrolledDeviceRecord>(devNs, nowMs)
        .map(item => item.value)
        .filter(dev => dev.tenantId === tid)
    },
  }
}

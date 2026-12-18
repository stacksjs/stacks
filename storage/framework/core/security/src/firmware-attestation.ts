import { Buffer } from 'node:buffer'
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'

/**
 * Signed Edge / IoT Firmware & SBOM Attestation Verifier.
 *
 * Verifies Ed25519-signed firmware manifests, checks semver security floors,
 * and rejects versions listed on a CVE revocation blocklist before boot/takeoff.
 */

export interface FirmwareManifestBody {
  deviceClass: string
  version: string
  artifactSha256: string
  sbomSha256: string
  releasedAt: string
}

export interface SignedFirmwareManifest extends FirmwareManifestBody {
  keyId: string
  signatureBase64Url: string
}

export interface FirmwareAttestationResult {
  approved: boolean
  reasons: string[]
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => v.replace(/^v/i, '').split('-')[0].split('.').map(n => Number.parseInt(n, 10) || 0)
  const pa = parse(a)
  const pb = parse(b)
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0)
      return diff > 0 ? 1 : -1
  }
  return 0
}

function canonicalManifestBytes(body: FirmwareManifestBody, keyId: string): Buffer {
  return Buffer.from(JSON.stringify({
    keyId,
    deviceClass: body.deviceClass,
    version: body.version,
    artifactSha256: body.artifactSha256,
    sbomSha256: body.sbomSha256,
    releasedAt: body.releasedAt,
  }), 'utf8')
}

export function signFirmwareManifest(
  body: FirmwareManifestBody,
  privateKeyPem: string,
  keyId: string,
): SignedFirmwareManifest {
  const signatureBase64Url = sign(
    null,
    canonicalManifestBytes(body, keyId),
    createPrivateKey(privateKeyPem),
  ).toString('base64url')
  return { ...body, keyId, signatureBase64Url }
}

export function verifyFirmwareAttestation(
  manifest: SignedFirmwareManifest,
  publicKeyPem: string,
  policy: {
    expectedDeviceClass?: string
    expectedArtifactSha256?: string
    minVersion?: string
    revokedVersions?: string[]
  } = {},
): FirmwareAttestationResult {
  const reasons: string[] = []

  if (!/^[a-f0-9]{64}$/i.test(manifest.artifactSha256))
    reasons.push('Invalid artifact SHA-256 format.')

  try {
    const ok = verify(
      null,
      canonicalManifestBytes(manifest, manifest.keyId),
      createPublicKey(publicKeyPem),
      Buffer.from(manifest.signatureBase64Url, 'base64url'),
    )
    if (!ok)
      reasons.push('Ed25519 firmware signature mismatch.')
  }
  catch {
    reasons.push('Firmware signature verification failed.')
  }

  if (policy.expectedDeviceClass && manifest.deviceClass !== policy.expectedDeviceClass)
    reasons.push(`Firmware device class '${manifest.deviceClass}' does not match '${policy.expectedDeviceClass}'.`)

  if (policy.expectedArtifactSha256 && manifest.artifactSha256.toLowerCase() !== policy.expectedArtifactSha256.toLowerCase())
    reasons.push('Measured binary SHA-256 does not match signed firmware manifest.')

  if (policy.revokedVersions?.includes(manifest.version))
    reasons.push(`Firmware version ${manifest.version} is revoked due to a security advisory (CVE blocklist).`)

  if (policy.minVersion && compareSemver(manifest.version, policy.minVersion) < 0)
    reasons.push(`Firmware version ${manifest.version} is below minimum required security floor ${policy.minVersion}.`)

  return { approved: reasons.length === 0, reasons }
}

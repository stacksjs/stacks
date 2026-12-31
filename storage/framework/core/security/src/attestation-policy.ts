/**
 * Declarative Hardware / Edge Device Attestation Policy Evaluator.
 *
 * Verifies device firmware minimum semver, trusted PCR/measurement allowlists,
 * secure-boot enforcement, debug-interface lockout, and attestation freshness
 * before issuing runtime credentials or admitting edge telemetry.
 */

export interface DeviceAttestationClaim {
  deviceId: string
  firmwareVersion: string
  measurementSha256: string
  secureBootEnabled: boolean
  debugPortLocked: boolean
  attestedAtMs: number
}

export interface AttestationPolicyRule {
  minFirmwareVersion: string
  allowedMeasurementsSha256: readonly string[]
  requireSecureBoot?: boolean
  requireDebugPortLocked?: boolean
  maxAttestationAgeMs?: number
}

export interface AttestationPolicyVerdict {
  trusted: boolean
  deviceId: string
  failures: string[]
}

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

const STRICT_SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

function parseSemver(v: string): ParsedSemver | null {
  if (typeof v !== 'string') return null

  const m = STRICT_SEMVER_RE.exec(v.trim())
  if (!m) return null

  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  }
}

function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1

  const len = Math.max(a.prerelease.length, b.prerelease.length)

  for (let i = 0; i < len; i++) {
    const ai = a.prerelease[i]
    const bi = b.prerelease[i]
    if (ai === undefined) return -1
    if (bi === undefined) return 1
    if (ai === bi) continue

    const aNum = /^\d+$/.test(ai)
    const bNum = /^\d+$/.test(bi)
    if (aNum && bNum) return Number(ai) - Number(bi)
    if (aNum) return -1
    if (bNum) return 1

    return ai < bi ? -1 : 1
  }

  return 0
}

export function evaluateAttestationPolicy(
  claim: DeviceAttestationClaim,
  policy: AttestationPolicyRule,
  nowMs: number = Date.now(),
): AttestationPolicyVerdict {
  const failures: string[] = []
  const reqBoot = policy.requireSecureBoot ?? true
  const reqDebugLock = policy.requireDebugPortLocked ?? true
  const maxAgeMs = policy.maxAttestationAgeMs ?? 300_000

  const actualVer = parseSemver(claim.firmwareVersion)
  const minVer = parseSemver(policy.minFirmwareVersion)

  if (!actualVer || !minVer) {
    failures.push(`Invalid firmware semver "${claim.firmwareVersion}" (minimum "${policy.minFirmwareVersion}")`)
  }
  else if (compareSemver(actualVer, minVer) < 0) {
    failures.push(`Firmware ${claim.firmwareVersion} is older than required minimum ${policy.minFirmwareVersion}`)
  }

  const normalizedAllowed = new Set(policy.allowedMeasurementsSha256.map(h => h.trim().toLowerCase()))

  if (!normalizedAllowed.has(claim.measurementSha256.trim().toLowerCase())) {
    failures.push('Device PCR/boot measurement digest is not in trusted allowlist')
  }

  if (reqBoot && !claim.secureBootEnabled) {
    failures.push('Hardware secure boot is disabled')
  }

  if (reqDebugLock && !claim.debugPortLocked) {
    failures.push('JTAG/SWD hardware debug port is unlocked')
  }

  if (
    !Number.isFinite(claim.attestedAtMs)
    || claim.attestedAtMs <= 0
    || !Number.isFinite(nowMs)
    || !Number.isFinite(maxAgeMs)
    || maxAgeMs <= 0
  ) {
    failures.push('Attestation timestamp or freshness policy window is invalid or non-finite')
  }
  else {
    const ageMs = nowMs - claim.attestedAtMs

    if (ageMs > maxAgeMs || ageMs < -30_000) {
      failures.push(`Attestation timestamp stale or skewed (age ${Math.round(ageMs / 1000)} s, max ${Math.round(maxAgeMs / 1000)} s)`)
    }
  }

  return {
    trusted: failures.length === 0,
    deviceId: claim.deviceId,
    failures,
  }
}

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

function parseSemver(v: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v.trim())
  if (!m) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i]! !== b[i]!) return a[i]! - b[i]!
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

  const ageMs = nowMs - claim.attestedAtMs
  if (ageMs > maxAgeMs || ageMs < -30_000) {
    failures.push(`Attestation timestamp stale or skewed (age ${Math.round(ageMs / 1000)} s, max ${Math.round(maxAgeMs / 1000)} s)`)
  }

  return {
    trusted: failures.length === 0,
    deviceId: claim.deviceId,
    failures,
  }
}

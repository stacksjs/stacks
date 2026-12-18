export interface GeoPoint {
  lat: number
  lon: number
}

export interface AuthAttemptEvent {
  ip: string
  accountId: string
  success: boolean
  geo?: GeoPoint
  nowMs?: number
}

export interface AuthThreatAssessment {
  riskScore: number
  action: 'allow' | 'step_up_mfa' | 'block'
  passwordSprayDetected: boolean
  credentialStuffingDetected: boolean
  impossibleTravelDetected: boolean
  travelSpeedKmh: number | null
  reasons: string[]
}

export interface StuffingGuardOptions {
  windowMs?: number
  sprayDistinctAccountsThreshold?: number
  stuffingDistinctIpsThreshold?: number
  maxPlausibleSpeedKmh?: number
}

export function haversineDistanceKm(a: GeoPoint, b: GeoPoint): number {
  const R = 6371
  const toRad = (deg: number) => (deg * Math.PI) / 180
  const dLat = toRad(b.lat - a.lat)
  const dLon = toRad(b.lon - a.lon)
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2
  return Number((2 * R * Math.asin(Math.min(1, Math.sqrt(s)))).toFixed(1))
}

export interface CredentialStuffingGuard {
  recordAttempt: (event: AuthAttemptEvent) => AuthThreatAssessment
}

export function createCredentialStuffingGuard(options: StuffingGuardOptions = {}): CredentialStuffingGuard {
  const windowMs = options.windowMs ?? 15 * 60_000
  const sprayThreshold = options.sprayDistinctAccountsThreshold ?? 5
  const stuffingThreshold = options.stuffingDistinctIpsThreshold ?? 5
  const maxSpeedKmh = options.maxPlausibleSpeedKmh ?? 950

  const failuresByIp = new Map<string, Array<{ accountId: string, ts: number }>>()
  const failuresByAccount = new Map<string, Array<{ ip: string, ts: number }>>()
  const lastSuccessGeo = new Map<string, { geo: GeoPoint, ts: number }>()

  function recordAttempt(event: AuthAttemptEvent): AuthThreatAssessment {
    const now = event.nowMs ?? Date.now()
    const cutoff = now - windowMs
    const reasons: string[] = []
    let riskScore = 0

    if (!event.success) {
      const ipList = (failuresByIp.get(event.ip) ?? []).filter(e => e.ts >= cutoff)
      ipList.push({ accountId: event.accountId, ts: now })
      failuresByIp.set(event.ip, ipList)

      const acctList = (failuresByAccount.get(event.accountId) ?? []).filter(e => e.ts >= cutoff)
      acctList.push({ ip: event.ip, ts: now })
      failuresByAccount.set(event.accountId, acctList)
    }

    const ipFailures = (failuresByIp.get(event.ip) ?? []).filter(e => e.ts >= cutoff)
    const distinctAccounts = new Set(ipFailures.map(e => e.accountId)).size
    const passwordSprayDetected = distinctAccounts >= sprayThreshold
    if (passwordSprayDetected) {
      riskScore += 55
      reasons.push(`Password spray detected from IP (${distinctAccounts} distinct accounts targeted in window).`)
    }

    const acctFailures = (failuresByAccount.get(event.accountId) ?? []).filter(e => e.ts >= cutoff)
    const distinctIps = new Set(acctFailures.map(e => e.ip)).size
    const credentialStuffingDetected = distinctIps >= stuffingThreshold
    if (credentialStuffingDetected) {
      riskScore += 45
      reasons.push(`Distributed credential stuffing detected on account (${distinctIps} distinct IPs failed in window).`)
    }

    let impossibleTravelDetected = false
    let travelSpeedKmh: number | null = null
    if (event.geo) {
      const prev = lastSuccessGeo.get(event.accountId)
      if (prev && now > prev.ts) {
        const distKm = haversineDistanceKm(prev.geo, event.geo)
        const hours = Math.max(0.01, (now - prev.ts) / 3_600_000)
        travelSpeedKmh = Number((distKm / hours).toFixed(1))
        if (distKm >= 100 && travelSpeedKmh > maxSpeedKmh) {
          impossibleTravelDetected = true
          riskScore += 60
          reasons.push(`Impossible travel velocity (${travelSpeedKmh} km/h over ${distKm} km).`)
        }
      }
      if (event.success && !impossibleTravelDetected) {
        lastSuccessGeo.set(event.accountId, { geo: event.geo, ts: now })
      }
    }

    riskScore = Math.min(100, riskScore)
    const action: AuthThreatAssessment['action'] = riskScore >= 80
      ? 'block'
      : riskScore >= 40
        ? 'step_up_mfa'
        : 'allow'

    return {
      riskScore,
      action,
      passwordSprayDetected,
      credentialStuffingDetected,
      impossibleTravelDetected,
      travelSpeedKmh,
      reasons,
    }
  }

  return { recordAttempt }
}

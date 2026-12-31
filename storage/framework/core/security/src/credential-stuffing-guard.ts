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
  maxTrackedKeys?: number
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
  const maxTrackedKeys = Math.max(64, Math.floor(options.maxTrackedKeys ?? 10_000))

  const failuresByIp = new Map<string, Array<{ accountId: string, ts: number }>>()
  const failuresByAccount = new Map<string, Array<{ ip: string, ts: number }>>()
  const lastSuccessGeo = new Map<string, { geo: GeoPoint, ts: number }>()

  function touchAndBound<V>(map: Map<string, V>, key: string, value: V): void {
    if (map.has(key))
      map.delete(key)
    map.set(key, value)

    while (map.size > maxTrackedKeys) {
      const oldest = map.keys().next().value
      if (oldest === undefined)
        break

      map.delete(oldest)
    }
  }

  function sweepExpired(cutoff: number): void {
    if (failuresByIp.size >= maxTrackedKeys) {
      for (const [ip, list] of failuresByIp.entries()) {
        const active = list.filter(e => e.ts >= cutoff)
        if (active.length === 0)
          failuresByIp.delete(ip)
        else if (active.length !== list.length)
          failuresByIp.set(ip, active)
      }
    }

    if (failuresByAccount.size >= maxTrackedKeys) {
      for (const [acct, list] of failuresByAccount.entries()) {
        const active = list.filter(e => e.ts >= cutoff)
        if (active.length === 0)
          failuresByAccount.delete(acct)
        else if (active.length !== list.length)
          failuresByAccount.set(acct, active)
      }
    }
  }

  function recordAttempt(event: AuthAttemptEvent): AuthThreatAssessment {
    const now = event.nowMs ?? Date.now()
    const cutoff = now - windowMs
    const reasons: string[] = []
    let riskScore = 0
    sweepExpired(cutoff)

    if (!event.success) {
      const ipList = (failuresByIp.get(event.ip) ?? []).filter(e => e.ts >= cutoff)
      ipList.push({ accountId: event.accountId, ts: now })
      touchAndBound(failuresByIp, event.ip, ipList)

      const acctList = (failuresByAccount.get(event.accountId) ?? []).filter(e => e.ts >= cutoff)
      acctList.push({ ip: event.ip, ts: now })
      touchAndBound(failuresByAccount, event.accountId, acctList)
    }

    const ipFailures = (failuresByIp.get(event.ip) ?? []).filter(e => e.ts >= cutoff)
    if (ipFailures.length === 0)
      failuresByIp.delete(event.ip)
    const distinctAccounts = new Set(ipFailures.map(e => e.accountId)).size
    const passwordSprayDetected = distinctAccounts >= sprayThreshold

    if (passwordSprayDetected) {
      riskScore += 55
      reasons.push(`Password spray detected from IP (${distinctAccounts} distinct accounts targeted in window).`)
    }

    const acctFailures = (failuresByAccount.get(event.accountId) ?? []).filter(e => e.ts >= cutoff)
    if (acctFailures.length === 0)
      failuresByAccount.delete(event.accountId)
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

      if (prev && now >= prev.ts) {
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
        touchAndBound(lastSuccessGeo, event.accountId, { geo: event.geo, ts: now })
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

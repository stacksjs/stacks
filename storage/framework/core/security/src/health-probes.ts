/**
 * Standardized Liveness & Readiness Health Probes for Stacks deployments
 * (Kubernetes, Docker, Hetzner, Cloudflare, and systemd watchdogs).
 */

export interface ReadinessProbeCheck {
  name: string
  critical?: boolean
  timeoutMs?: number
  check: () => Promise<{ ok: boolean, detail?: string }> | { ok: boolean, detail?: string }
}

export interface ReadinessProbeResult {
  name: string
  status: 'ok' | 'degraded' | 'fail'
  critical: boolean
  latencyMs: number
  detail?: string
}

export interface ReadinessReport {
  status: 'ok' | 'degraded' | 'fail'
  httpStatus: 200 | 503
  checkedAt: string
  checks: ReadinessProbeResult[]
}

export function buildLivenessProbe(service: string = 'stacks-app', now: Date = new Date()): {
  ok: true
  status: 'alive'
  service: string
  uptimeSeconds: number
  timestamp: string
} {
  return {
    ok: true,
    status: 'alive',
    service,
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: now.toISOString(),
  }
}

export async function evaluateReadinessProbes(
  probes: readonly ReadinessProbeCheck[],
  now: Date = new Date(),
): Promise<ReadinessReport> {
  const checks: ReadinessProbeResult[] = []

  for (const probe of probes) {
    const critical = probe.critical !== false
    const timeoutMs = Math.max(100, Math.min(10_000, probe.timeoutMs ?? 2_000))
    const started = Date.now()

    try {
      const outcome = await Promise.race([
        Promise.resolve(probe.check()),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('probe timeout')), timeoutMs)),
      ])
      const latencyMs = Date.now() - started
      checks.push({
        name: probe.name,
        status: outcome.ok ? 'ok' : critical ? 'fail' : 'degraded',
        critical,
        latencyMs,
        ...(outcome.detail ? { detail: outcome.detail } : {}),
      })
    }
    catch (err) {
      checks.push({
        name: probe.name,
        status: critical ? 'fail' : 'degraded',
        critical,
        latencyMs: Date.now() - started,
        detail: err instanceof Error ? err.message : 'Probe error',
      })
    }
  }

  const hasFail = checks.some(c => c.status === 'fail')
  const hasDegraded = checks.some(c => c.status === 'degraded')
  const status: ReadinessReport['status'] = hasFail ? 'fail' : hasDegraded ? 'degraded' : 'ok'

  return {
    status,
    httpStatus: hasFail ? 503 : 200,
    checkedAt: now.toISOString(),
    checks,
  }
}

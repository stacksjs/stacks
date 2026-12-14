export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface PublicHttpsProbeResult {
  domain: string
  reachable: boolean
  status?: number
  httpReachable?: boolean
  error?: string
  diagnosis?: string
}

/**
 * Verify that a freshly deployed public domain actually answers over HTTPS
 * before `buddy deploy` declares it live.
 *
 * When HTTPS fails to connect or times out while HTTP (port 80) responds and
 * Cloudflare CDN fronting is not configured, the most common cause on shared
 * origin boxes is a firewall/security group that accepts port 443 from
 * Cloudflare edge IPs only. Reporting that diagnosis immediately turns a
 * silent timeout into an actionable fix.
 */
export async function probePublicHttpsReachability(
  domain: string,
  options: {
    cloudflareCdnEnabled?: boolean
    timeoutMs?: number
    fetcher?: FetchLike
  } = {},
): Promise<PublicHttpsProbeResult> {
  const fetcher = options.fetcher ?? fetch
  const timeoutMs = options.timeoutMs ?? 4500
  const host = domain.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '')

  try {
    const res = await fetcher(`https://${host}/`, {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
    return {
      domain: host,
      reachable: true,
      status: res.status,
    }
  }
  catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    let httpReachable = false
    try {
      const httpRes = await fetcher(`http://${host}/`, {
        method: 'HEAD',
        redirect: 'manual',
        signal: AbortSignal.timeout(Math.min(timeoutMs, 3000)),
      })
      httpReachable = httpRes.status > 0
    }
    catch {
      httpReachable = false
    }

    let diagnosis: string
    if (httpReachable && !options.cloudflareCdnEnabled) {
      diagnosis = `https://${host} timed out on port 443 while http://${host} answered on port 80. `
        + `This server likely restricts port 443 to Cloudflare edge IPs. `
        + `Configure Cloudflare fronting in config/cloud.ts (infrastructure.dns.provider: 'cloudflare' with registrar + infrastructure.compute.proxy.cdn) and set CLOUDFLARE_API_TOKEN, or allow public TCP 443 on the server firewall.`
    }
    else if (options.cloudflareCdnEnabled) {
      diagnosis = `https://${host} is not reachable yet (${error}). If the zone was just delegated to Cloudflare, wait for nameserver propagation and edge certificate activation, then re-run buddy deploy.`
    }
    else {
      diagnosis = `https://${host} did not respond (${error}). Verify DNS propagation, firewall rules for TCP 443, and rpx TLS certificate status.`
    }

    return {
      domain: host,
      reachable: false,
      httpReachable,
      error,
      diagnosis,
    }
  }
}

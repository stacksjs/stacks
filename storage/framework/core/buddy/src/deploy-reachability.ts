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

export interface CloudflarePurgeResult {
  domain: string
  purged: boolean
  zoneId?: string
  zoneName?: string
  mode?: 'files' | 'everything'
  skippedReason?: string
  error?: string
}

/**
 * Purge Cloudflare edge cache for a freshly deployed domain so cached HTML
 * never points visitors at rotated `/_stx/` CSS or JS bundle hashes from the
 * previous release.
 */
export async function purgeCloudflareCacheAfterDeploy(
  domain: string,
  options: {
    apiToken?: string
    paths?: readonly string[]
    timeoutMs?: number
    fetcher?: FetchLike
  } = {},
): Promise<CloudflarePurgeResult> {
  const host = domain.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
  const token = options.apiToken?.trim()
  if (!token)
    return { domain: host, purged: false, skippedReason: 'CLOUDFLARE_API_TOKEN not set' }

  const fetcher = options.fetcher ?? fetch
  const timeoutMs = options.timeoutMs ?? 8000
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
  const parts = host.split('.').filter(Boolean)

  try {
    let zoneId = ''
    let zoneName = ''
    for (let i = 0; i <= parts.length - 2; i++) {
      const candidate = parts.slice(i).join('.')
      const zoneRes = await fetcher(`https://api.cloudflare.com/client/v4/zones?name=${encodeURIComponent(candidate)}`, {
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!zoneRes.ok) continue
      const body = await zoneRes.json() as { success?: boolean, result?: Array<{ id?: string, name?: string }> }
      if (body.success && body.result?.[0]?.id) {
        zoneId = body.result[0].id
        zoneName = body.result[0].name ?? candidate
        break
      }
    }

    if (!zoneId)
      return { domain: host, purged: false, skippedReason: `no Cloudflare zone found for ${host}` }

    const paths = options.paths?.length ? options.paths : ['/', '/login', '/register', '/blog']
    const files = Array.from(new Set(paths.map(p => `https://${host}${p.startsWith('/') ? p : `/${p}`}`)))
    const purgeUrl = `https://api.cloudflare.com/client/v4/zones/${zoneId}/purge_cache`

    const filesRes = await fetcher(purgeUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ files }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const filesBody = await filesRes.json().catch(() => ({})) as { success?: boolean }
    if (filesRes.ok && filesBody.success)
      return { domain: host, purged: true, zoneId, zoneName, mode: 'files' }

    const allRes = await fetcher(purgeUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ purge_everything: true }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const allBody = await allRes.json().catch(() => ({})) as { success?: boolean, errors?: Array<{ message?: string }> }
    if (allRes.ok && allBody.success)
      return { domain: host, purged: true, zoneId, zoneName, mode: 'everything' }

    return {
      domain: host,
      purged: false,
      zoneId,
      zoneName,
      error: allBody.errors?.map(e => e.message).filter(Boolean).join('; ') || `HTTP ${allRes.status}`,
    }
  }
  catch (err) {
    return {
      domain: host,
      purged: false,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

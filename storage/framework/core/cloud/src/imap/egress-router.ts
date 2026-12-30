/**
 * Pluggable multi-IP weighted pool, warmup-overflow, and automatic failover
 * egress router for `@stacksjs/cloud` SMTP & HTTP mail delivery.
 *
 * Supports:
 * - Built-in `direct-mx` / `smtp-relay` egress (binding outbound sockets via `localAddress`)
 * - Pluggable `kumomta` / `stalwart` HTTP-inject control-plane adapter for 400K+/hr clusters
 * - Strict `X-CommsHQ-Pool` / `X-Capsule-Pool` isolation (never falls back to default pool)
 * - Explicit `X-CommsHQ-Ip` / `X-Capsule-Ip` pinning validation
 * - 14-day warmup daily cap with `warmup_overflow` routing to cluster default pool
 * - Automatic failover to healthy backup IPs when an egress IP fails
 */

export interface EgressIpNode {
  id: string
  address: string
  status: 'active' | 'warming' | 'quarantined' | 'released'
  weight: number
  warmupDailyCap?: number | null
  sentToday?: number
  egressDownSince?: string | null
}

export interface EgressPoolConfig {
  id: string
  name: string
  warmupOverflow: boolean
  ips: readonly EgressIpNode[]
}

export interface EgressClusterTopology {
  clusterId: string
  defaultPool: readonly EgressIpNode[]
  attachedPools: readonly EgressPoolConfig[]
  warmupOverflow: boolean
}

export type EgressSelectionResult
  = | { ok: true, ip: EgressIpNode, poolName: string, overflowedToDefault: boolean, fallbackIps: EgressIpNode[] }
    | { ok: false, smtpCode: 550 | 451, enhancedCode: string, error: string }

function pickWeighted(candidates: readonly EgressIpNode[], random: () => number): EgressIpNode[] {
  const remaining = [...candidates]
  const ordered: EgressIpNode[] = []

  while (remaining.length > 0) {
    const totalWeight = remaining.reduce((sum, ip) => sum + Math.max(1, ip.weight), 0)
    let r = random() * totalWeight
    let chosenIdx = remaining.length - 1

    for (let i = 0; i < remaining.length; i++) {
      r -= Math.max(1, remaining[i]!.weight)

      if (r <= 0) {
        chosenIdx = i
        break
      }
    }

    ordered.push(remaining.splice(chosenIdx, 1)[0]!)
  }

  return ordered
}

function isLive(ip: EgressIpNode): boolean {
  return (ip.status === 'active' || ip.status === 'warming') && !ip.egressDownSince
}

function hasWarmupRoom(ip: EgressIpNode): boolean {
  if (ip.status !== 'warming') return true
  if (ip.warmupDailyCap === null || ip.warmupDailyCap === undefined) return true

  return (ip.sentToday ?? 0) < ip.warmupDailyCap
}

/**
 * Select the egress IP (and ordered failover backups) for one message.
 */
export function selectEgressIp(
  topology: EgressClusterTopology,
  request: { poolName?: string, pinnedIp?: string } = {},
  random: () => number = Math.random,
): EgressSelectionResult {
  const requestedPool = request.poolName?.trim().toLowerCase()
  const pinnedIp = request.pinnedIp?.trim()

  let poolNodes: readonly EgressIpNode[]
  let effectivePoolName = 'default'
  let allowOverflow = topology.warmupOverflow

  if (requestedPool && requestedPool !== 'default') {
    const attached = topology.attachedPools.find(p => p.name.toLowerCase() === requestedPool)
    if (!attached) {
      return {
        ok: false,
        smtpCode: 550,
        enhancedCode: '5.7.1',
        error: `X-CommsHQ-Pool (${requestedPool}) is not a sending pool on this cluster`,
      }
    }

    poolNodes = attached.ips
    effectivePoolName = attached.name
    allowOverflow = attached.warmupOverflow
  }
  else {
    poolNodes = topology.defaultPool
  }

  if (pinnedIp) {
    const searchSpace = requestedPool
      ? poolNodes
      : [...topology.defaultPool, ...topology.attachedPools.flatMap(p => p.ips)]
    const match = searchSpace.find(ip => ip.address === pinnedIp && isLive(ip))
    if (!match) {
      return {
        ok: false,
        smtpCode: 550,
        enhancedCode: '5.7.1',
        error: `X-CommsHQ-Ip (${pinnedIp}) is not a live sending IP on this cluster`,
      }
    }

    return { ok: true, ip: match, poolName: effectivePoolName, overflowedToDefault: false, fallbackIps: [] }
  }

  const livePool = poolNodes.filter(isLive)

  if (livePool.length === 0) {
    return {
      ok: false,
      smtpCode: 550,
      enhancedCode: '5.7.1',
      error: requestedPool && requestedPool !== 'default'
        ? `X-CommsHQ-Pool (${requestedPool}) has no live sending IPs`
        : 'Cluster has no live sending IPs',
    }
  }

  const readyPool = livePool.filter(hasWarmupRoom)

  if (readyPool.length > 0) {
    const ordered = pickWeighted(readyPool, random)
    return {
      ok: true,
      ip: ordered[0]!,
      poolName: effectivePoolName,
      overflowedToDefault: false,
      fallbackIps: ordered.slice(1),
    }
  }

  // Every live IP in the pool has hit today's warmup daily cap
  if (allowOverflow && effectivePoolName !== 'default') {
    const defaultReady = topology.defaultPool.filter(ip => isLive(ip) && hasWarmupRoom(ip))

    if (defaultReady.length > 0) {
      const ordered = pickWeighted(defaultReady, random)
      return {
        ok: true,
        ip: ordered[0]!,
        poolName: 'default',
        overflowedToDefault: true,
        fallbackIps: ordered.slice(1),
      }
    }
  }

  return {
    ok: false,
    smtpCode: 451,
    enhancedCode: '4.7.0',
    error: 'Warming IPs have reached their daily warm-up cap and overflow is disabled',
  }
}

export interface EgressAdapterMessage {
  envelopeFrom: string
  recipients: string[]
  rawMime: string
  egressIp: EgressIpNode
  poolName: string
  messageId: string
  uniqueArgs?: Record<string, string | number | boolean | null>
}

export interface EgressAdapterResult {
  ok: boolean
  smtpCode?: number
  response?: string
  egressDown?: boolean
}

export interface EgressTransportAdapter {
  readonly name: 'direct-mx' | 'smtp-relay' | 'kumomta' | 'stalwart' | 'ses'
  deliver: (message: EgressAdapterMessage) => Promise<EgressAdapterResult>
}

/**
 * KumoMTA / Stalwart HTTP Injection adapter for 400K+/hr managed clusters.
 * Posts the already DKIM-signed RFC 5322 message along with the chosen egress
 * IP/pool metadata to the Rust MTA control plane.
 */
export function createHttpMtaEgressAdapter(options: {
  name: 'kumomta' | 'stalwart'
  endpointUrl: string
  authHeader?: string
  timeoutMs?: number
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
}): EgressTransportAdapter {

  const fetcher = options.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init))
  return {
    name: options.name,
    async deliver(msg): Promise<EgressAdapterResult> {
      try {
        const res = await fetcher(options.endpointUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(options.authHeader ? { Authorization: options.authHeader } : {}),
          },
          body: JSON.stringify({
            envelope_sender: msg.envelopeFrom,
            recipients: msg.recipients.map(email => ({ email })),
            content: msg.rawMime,
            routing: {
              egress_ip: msg.egressIp.address,
              egress_pool: msg.poolName,
              message_id: msg.messageId,
            },
            meta: msg.uniqueArgs ?? {},
          }),
          signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
        })
        const text = await res.text().catch(() => '')
        return {
          ok: res.ok,
          smtpCode: res.ok ? 250 : res.status >= 500 ? 451 : 550,
          response: text.slice(0, 500) || (res.ok ? '250 2.0.0 Ok: queued' : `HTTP ${res.status}`),
          egressDown: res.status === 502 || res.status === 503 || res.status === 504,
        }
      }
      catch (err) {
        return {
          ok: false,
          smtpCode: 451,
          response: err instanceof Error ? err.message : String(err),
          egressDown: true,
        }
      }
    },
  }
}

/**
 * Deliver a message with automatic IP failover across the selected pool's
 * backup IPs whenever the primary egress node fails.
 */
export async function deliverWithIpFailover(
  adapter: EgressTransportAdapter,
  selection: Extract<EgressSelectionResult, { ok: true }>,
  base: Omit<EgressAdapterMessage, 'egressIp' | 'poolName'>,
  onIpDown?: (ip: EgressIpNode, reason: string) => void | Promise<void>,
): Promise<EgressAdapterResult & { usedIp: EgressIpNode }> {
  const candidates = [selection.ip, ...selection.fallbackIps]
  let last: EgressAdapterResult = { ok: false, smtpCode: 451, response: 'No egress IPs available' }
  let usedIp = selection.ip

  for (const ip of candidates) {
    usedIp = ip
    const res = await adapter.deliver({ ...base, egressIp: ip, poolName: selection.poolName })
    last = res
    if (res.ok) return { ...res, usedIp }

    if (res.egressDown) {
      await onIpDown?.(ip, res.response || 'Egress failure')
      continue
    }
    break
  }

  return { ...last, usedIp }
}

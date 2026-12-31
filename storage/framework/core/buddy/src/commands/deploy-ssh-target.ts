/**
 * Where an SSH deploy is going, and what it is allowed to do when it gets there.
 *
 * `buddy deploy` has two SSH-shaped targets: a Hetzner box ts-cloud provisioned
 * and a plain Linux host somebody already owns (`cloud.provider: 'ssh'`, a
 * Raspberry Pi being the case this was built for). Everything they differ on is
 * decided here, in pure functions, so the decisions can be tested without a box:
 * which host and user to talk to, whether the address is one the public DNS may
 * ever hear about, and what to tell the user at the end.
 *
 * The Hetzner path keeps its exact behaviour. `hetznerTarget` reproduces the
 * `root@<ip>` on port 22 the raw `execSync('ssh ...')` call sites built inline,
 * argument for argument, so routing them through here changes nothing for it.
 */

import { healthCheckHeaders } from '../deploy-protection'

/** A provider whose deploy runs over SSH rather than CloudFormation. */
export type SshPipelineProvider = 'hetzner' | 'ssh'

/** Tuning that only applies to a small single-board computer. */
export type SshProfile = 'raspberry-pi' | 'generic'

/** How much the deploy trusts a host key it has not seen before. */
export type SshHostKeyPolicy = 'pin' | 'accept-new' | 'insecure'

/** Everything needed to open an SSH connection to the deploy target. */
export interface SshTarget {
  host: string
  user: string
  port: number
  /** Absolute path to a private key, or undefined to let ssh decide (agent, ~/.ssh/config). */
  identityFile?: string
  profile: SshProfile
  hostKey: SshHostKeyPolicy
}

/** Supported host roles in a multi-host SSH fleet. */
export type SshHostRole = 'app' | 'worker' | 'web' | 'cron'

/** One host as declared in `ssh.hosts` or `cloud.hosts`. */
export interface SshHostConfig {
  host?: string
  name?: string
  user?: string
  port?: number
  privateKeyPath?: string
  role?: string
  profile?: SshProfile
  hostKey?: SshHostKeyPolicy
}

/** A resolved SSH deploy target annotated with its fleet role. */
export interface SshFleetTarget extends SshTarget {
  role: SshHostRole
  name?: string
}

/** Resolved multi-host SSH fleet grouped by role. */
export interface SshFleetTargets {
  all: SshFleetTarget[]
  byRole: Record<SshHostRole, SshFleetTarget[]>
}

export interface FleetRollingDeployOptions {
  maxConcurrency?: number
  healthCheckUrl?: string | ((target: SshFleetTarget) => string)
}

export interface FleetDeployBatchTarget extends SshFleetTarget {
  healthCheckUrl?: string
}

export interface FleetDeployBatch {
  index: number
  roleGroup: 'web-app' | 'background'
  targets: FleetDeployBatchTarget[]
}

export interface FleetRollingDeployPlan {
  totalTargets: number
  maxConcurrency: number
  batches: FleetDeployBatch[]
}

export interface CutoverHealthCheckResult {
  ok: boolean
  status?: number
  message?: string
}

export interface CutoverHealthRollbackOptions {
  checkHealth: (attempt: number) => Promise<boolean | CutoverHealthCheckResult>
  rollback: (reason: string) => Promise<void>
  retries?: number
  intervalMs?: number
  sleep?: (ms: number) => Promise<void>
}

export interface CutoverHealthRollbackResult {
  healthy: boolean
  rolledBack: boolean
  attempts: number
  reason?: string
  rollbackError?: string
}

/** The `ssh` block of a ts-cloud config. */
export interface SshConfigBlock {
  hosts?: SshHostConfig[]
  hostKey?: SshHostKeyPolicy
  sudo?: boolean
  profile?: SshProfile
  /** A public address for DNS, or 'auto' to discover it at deploy time. */
  publicIp?: 'auto' | string
  lan?: { hostname?: string, tls?: 'local-ca' | 'off' }
}

const DEFAULT_SSH_PORT = 22
const DEFAULT_CONNECT_TIMEOUT_SECS = 15

/** True for the providers that deploy by copying a tarball over SSH. */
export function isSshPipelineProvider(provider: string | undefined): provider is SshPipelineProvider {
  return provider === 'hetzner' || provider === 'ssh'
}

/** Expand a leading `~/` against the current user's home directory. */
function expandHome(value: string, env: NodeJS.ProcessEnv): string {
  if (!value.startsWith('~/'))
    return value

  const home = env.HOME || env.USERPROFILE
  return home ? `${home}/${value.slice(2)}` : value
}

/**
 * The target a Hetzner deploy has always used: root, port 22, key left to ssh.
 *
 * Passing an already-built target through unchanged lets a call site accept
 * either an IP string (every existing caller) or a full target.
 */
export function hetznerTarget(ip: string, env: Record<string, string | undefined> = process.env): SshTarget {
  return { host: ip, user: 'root', port: DEFAULT_SSH_PORT, profile: 'generic', hostKey: 'accept-new', ...(env.TS_CLOUD_SSH_KEY ? { identityFile: env.TS_CLOUD_SSH_KEY } : {}) }
}

/** Normalise a call-site argument that may still be a bare IP string. */
export function toSshTarget(value: string | SshTarget): SshTarget {
  return typeof value === 'string' ? hetznerTarget(value) : value
}

/**
 * Resolve the SSH target for a `provider: 'ssh'` deploy.
 *
 * Precedence is env over config, so a CI run or a one-off can point at another
 * box without editing `config/cloud.ts`. Returns null when no host is known at
 * all; the caller turns that into a message about what to configure, because
 * "no host" is a setup mistake rather than a failure worth a stack trace.
 */
export function resolveSshTarget(
  tsCloudConfig: { ssh?: SshConfigBlock } | undefined,
  env: NodeJS.ProcessEnv = process.env,
): SshTarget | null {
  const ssh = tsCloudConfig?.ssh
  const hosts = Array.isArray(ssh?.hosts) ? ssh.hosts : []
  // A host with no role is the app host; that is the only role v1 deploys to.
  const declared = hosts.find(entry => !entry?.role || entry.role === 'app')

  const host = env.TS_CLOUD_SSH_HOST || declared?.host
  if (!host)
    return null

  const user = env.TS_CLOUD_SSH_USER || declared?.user || 'root'

  const envPort = env.TS_CLOUD_SSH_PORT ? Number.parseInt(env.TS_CLOUD_SSH_PORT, 10) : Number.NaN
  const configPort = Number(declared?.port)
  const port = Number.isFinite(envPort) && envPort > 0
    ? envPort
    : Number.isFinite(configPort) && configPort > 0 ? configPort : DEFAULT_SSH_PORT

  const key = env.TS_CLOUD_SSH_KEY || declared?.privateKeyPath
  const hostKeyRaw = env.TS_CLOUD_SSH_HOST_KEY || ssh?.hostKey
  const hostKey: SshHostKeyPolicy = hostKeyRaw === 'accept-new' || hostKeyRaw === 'insecure' ? hostKeyRaw : 'pin'

  const profileRaw = env.TS_CLOUD_SSH_PROFILE || ssh?.profile
  const profile: SshProfile = profileRaw === 'raspberry-pi' ? 'raspberry-pi' : 'generic'

  return {
    host,
    user,
    port,
    identityFile: key ? expandHome(key, env) : undefined,
    profile,
    hostKey,
  }
}

/**
 * The argv for an `ssh` invocation against a target.
 *
 * For a Hetzner target this is byte-identical to the array the call sites built
 * inline, so nothing about that path changes. A pinned host key is expressed as
 * `StrictHostKeyChecking=yes` against a known_hosts the caller supplies; ts-cloud
 * writes the pin, so buddy only has to honour it.
 */
export function sshCliArgs(
  target: SshTarget,
  options: { connectTimeoutSec?: number, knownHostsFile?: string } = {},
): string[] {
  if (!target.user || target.user.startsWith('-') || /[\s\0]/.test(target.user))
    throw new Error(`[ssh] Invalid SSH username: ${JSON.stringify(target.user)}`)
  if (!target.host || target.host.startsWith('-') || /[\s\0]/.test(target.host))
    throw new Error(`[ssh] Invalid SSH host: ${JSON.stringify(target.host)}`)

  const timeout = options.connectTimeoutSec ?? DEFAULT_CONNECT_TIMEOUT_SECS
  const args: string[] = []

  if (target.hostKey === 'insecure') {
    args.push('-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null')
  }
  else if (target.hostKey === 'pin') {
    // Never silently downgrade pinned host-key enforcement to accept-new.
    args.push('-o', 'StrictHostKeyChecking=yes')
    if (options.knownHostsFile)
      args.push('-o', `UserKnownHostsFile=${options.knownHostsFile}`)
  }
  else {
    args.push('-o', 'StrictHostKeyChecking=accept-new')
    if (options.knownHostsFile)
      args.push('-o', `UserKnownHostsFile=${options.knownHostsFile}`)
  }

  args.push('-o', 'BatchMode=yes', '-o', `ConnectTimeout=${timeout}`)

  if (target.port !== DEFAULT_SSH_PORT)
    args.push('-p', String(target.port))

  if (target.identityFile)
    args.push('-i', target.identityFile)

  args.push('--', `${target.user}@${target.host}`)
  return args
}

/** The options object ts-cloud's own SSH helpers take for this target. */
export function remoteExecOptions(
  target: SshTarget,
  connectTimeoutSec: number = DEFAULT_CONNECT_TIMEOUT_SECS,
): { user: string, port?: number, identityFile?: string, connectTimeoutSec: number } {
  return {
    user: target.user,
    ...(target.port !== DEFAULT_SSH_PORT ? { port: target.port } : {}),
    ...(target.identityFile ? { identityFile: target.identityFile } : {}),
    connectTimeoutSec,
  }
}

/**
 * True for an address the public internet cannot route to.
 *
 * A LAN deploy must never publish its own address: an A record pointing at
 * 192.168.x.y is not merely useless, it hands every visitor's browser a name
 * that resolves to whatever sits at that address on THEIR network. Bare
 * hostnames and mDNS names count as private for the same reason.
 */
export function isPrivateHost(host: string): boolean {
  const value = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!value)
    return true

  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value)

  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    if (a === 10 || a === 127 || a === 0)
      return true
    if (a === 172 && b >= 16 && b <= 31)
      return true
    if (a === 192 && b === 168)
      return true
    // Carrier-grade NAT: routable-looking, unreachable from outside the ISP.
    if (a === 100 && b >= 64 && b <= 127)
      return true
    if (a === 169 && b === 254)
      return true

    return false
  }

  if (value.includes(':')) {
    if (value === '::1' || value === '::')
      return true
    // Unique-local fc00::/7 and link-local fe80::/10.
    if (/^f[cd]/.test(value) || /^fe[89ab]/.test(value))
      return true

    return false
  }

  if (value === 'localhost')
    return true

  // mDNS and the conventional private suffixes, plus any single-label name.
  if (/\.(local|localhost|internal|lan|intranet|home\.arpa)$/.test(value))
    return true

  return !value.includes('.')
}

/**
 * Whether this deploy was asked to leave DNS where it is (`--hold-dns`).
 *
 * A first deploy to a new server publishes its address as the last step, which
 * is right for a new app and wrong for one that is moving: the records would
 * leave the server that has the data for one whose database is still empty.
 * Held, the release ships, starts and passes its health check on the new
 * server while every visitor is still answered by the old one, so the data can
 * be restored and checked before a second, ordinary deploy cuts over.
 */
export function dnsHeld(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.STACKS_DEPLOY_HOLD_DNS
  return value === '1' || value === 'true'
}

/**
 * Whether this deploy may publish DNS, request certificates and touch the CDN.
 *
 * Hetzner always may. An SSH host may only when it has an address the world can
 * reach and at least one site that claims a domain, because ACME validation and
 * an A record are both meaningless otherwise. `TS_CLOUD_SSH_PUBLISH_DNS` forces
 * the answer either way, for a Pi behind a port forward whose public address
 * this process cannot see.
 */
export function dnsPublishingAllowed(input: {
  provider: string
  publicIp?: string
  /** A site may declare one domain or several; either counts as claiming one. */
  sites?: Record<string, { domain?: string | string[] } | null | undefined>
  env?: NodeJS.ProcessEnv
}): boolean {

  if (input.provider !== 'ssh')
    return true

  const override = (input.env ?? process.env).TS_CLOUD_SSH_PUBLISH_DNS
  if (override === '0' || override === 'false')
    return false

  const hasDomain = Object.values(input.sites ?? {}).some((site) => {
    const domain = site?.domain
    return Array.isArray(domain) ? domain.length > 0 : Boolean(domain)
  })
  if (!hasDomain)
    return false

  if (override === '1' || override === 'true')
    return true

  return Boolean(input.publicIp) && !isPrivateHost(input.publicIp as string)
}

/**
 * Merge a pin over whatever is already recorded for this stack.
 *
 * The driver writes its own pin while provisioning, carrying things only it
 * learns: the host key fingerprint it pinned, the address the box reports on
 * the local network, which bootstrap version ran. A caller that then writes its
 * own pin over the top silently discards them. Only keys this caller actually
 * has a value for are allowed to win.
 */
export function mergeSshStatePin(
  existing: Record<string, unknown> | null | undefined,
  next: Record<string, unknown>,
): Record<string, unknown> {
  if (!existing || existing.provider !== 'ssh')
    return next

  const merged: Record<string, unknown> = { ...existing }

  for (const [key, value] of Object.entries(next)) {
    if (value !== undefined && value !== null && value !== '')
      merged[key] = value
  }

  return merged
}

/** The persisted pin an SSH deploy writes so the next one skips discovery. */
export function sshStatePin(input: {
  stackName: string
  target: SshTarget
  deployStoragePath?: string
  hostKeyFingerprint?: string
  lanIp?: string
  bootstrapVersion?: number
}): Record<string, unknown> {

  return {
    provider: 'ssh',
    stackName: input.stackName,
    host: input.target.host,
    // ts-cloud resolves a target from `publicIp`; keeping it means the shared
    // lookup path needs no special case for this provider.
    publicIp: input.target.host,
    sshUser: input.target.user,
    sshPort: input.target.port,
    ...(input.target.identityFile ? { sshPrivateKeyPath: input.target.identityFile } : {}),
    ...(input.hostKeyFingerprint ? { hostKeyFingerprint: input.hostKeyFingerprint } : {}),
    ...(input.lanIp ? { lanIp: input.lanIp } : {}),
    profile: input.target.profile,
    deployStoragePath: input.deployStoragePath ?? '/var/ts-cloud/staging',
    ...(input.bootstrapVersion ? { bootstrapVersion: input.bootstrapVersion } : {}),
  }
}

/**
 * Where to reach the app on the local network after a LAN deploy.
 *
 * The gateway answers on 443 for the hostname it holds a local certificate for,
 * so that is the address to lead with. Each site's own port is listed too: only
 * one name resolves over mDNS, so a second site is reachable by port until the
 * user gives it a name their router or hosts file can resolve.
 */
export function lanUrls(
  sites: Record<string, { domain?: string | string[], port?: number } | null | undefined> | undefined,
  target: SshTarget,
  lanHostname?: string,
): string[] {
  const gatewayHost = lanHostname || target.host
  const urls = [`https://${gatewayHost}`]

  for (const site of Object.values(sites ?? {})) {
    const port = Number(site?.port)
    // 127.0.0.1-bound sites are internal; they never answer from off the box.
    if (Number.isFinite(port) && port > 0)
      urls.push(`http://${gatewayHost}:${port}`)
  }

  return urls
}

/** What to call this deploy target in log lines the user reads. */
export function deployTargetLabel(provider: string, profile?: SshProfile): string {
  if (provider === 'hetzner')
    return 'Hetzner Cloud'

  if (provider === 'aws')
    return 'AWS EC2'

  if (provider === 'ssh')
    return profile === 'raspberry-pi' ? 'Raspberry Pi over SSH' : 'SSH host'

  return provider
}

/** One server as the fleet listing reports it. */
export interface SshInventoryServer {
  id: string
  name: string
  status: string
  ipv4?: string
  ipv6?: string
  type?: string
  location?: string
  labels: Record<string, string>
  project?: string
  environment?: string
  role?: string
}

/**
 * The fleet of an `ssh` project, assembled without a provider API.
 *
 * There is nothing to enumerate: a host is in the fleet because the config or a
 * previous deploy's state pin names it. Hosts are keyed by address so a pin and
 * the config entry it came from do not list the same box twice, and the config
 * wins, because it is what the next deploy will actually use.
 */
export function sshFleetFromConfigAndState(
  tsCloudConfig: { ssh?: SshConfigBlock, project?: { slug?: string } } | undefined,
  pins: Array<Record<string, unknown>> = [],
): SshInventoryServer[] {
  const project = tsCloudConfig?.project?.slug
  const byHost = new Map<string, SshInventoryServer>()

  for (const pin of pins) {
    if (pin?.provider !== 'ssh')
      continue

    const host = typeof pin.host === 'string'
      ? pin.host
      : typeof pin.publicIp === 'string' ? pin.publicIp : ''
    if (!host)
      continue

    const stackName = typeof pin.stackName === 'string' ? pin.stackName : ''
    byHost.set(host, {
      id: host,
      name: stackName || host,
      // Nothing polls these hosts, so 'running' would be a claim rather than an
      // observation. `buddy server:doctor` is what actually asks.
      status: 'unknown',
      ipv4: isPrivateHost(host) ? undefined : host,
      labels: {},
      project,
      environment: stackName.includes('-') ? stackName.slice(stackName.lastIndexOf('-') + 1) : undefined,
      role: 'app',
    })
  }

  for (const entry of tsCloudConfig?.ssh?.hosts ?? []) {
    if (!entry?.host)
      continue

    const existing = byHost.get(entry.host)
    byHost.set(entry.host, {
      ...existing,
      id: entry.host,
      name: existing?.name || entry.host,
      status: existing?.status || 'unknown',
      ipv4: isPrivateHost(entry.host) ? undefined : entry.host,
      labels: existing?.labels ?? {},
      project,
      role: entry.role || 'app',
    })
  }

  return [...byHost.values()].sort((a, b) => a.name.localeCompare(b.name))
}

function normalizeSshRole(raw?: string): SshHostRole {
  const role = String(raw ?? '').trim().toLowerCase()
  if (role === 'worker' || role === 'web' || role === 'cron' || role === 'app')
    return role

  return 'app'
}

/**
 * Resolve ALL SSH fleet targets declared in `cloud.hosts` or `cloud.ssh.hosts`,
 * grouped by role (`app`, `worker`, `web`, `cron`).
 *
 * Unlike `resolveSshTarget` (which picks only the first app host for v1 single-box
 * deploys), this returns the complete fleet so rolling deployments can update
 * every web, app, worker, and cron host in role-ordered batches.
 */
export function resolveSshFleetTargets(
  cloudConfig: { ssh?: SshConfigBlock, hosts?: SshHostConfig[] } | undefined,
  env: NodeJS.ProcessEnv = process.env,
): SshFleetTargets {
  const byRole: Record<SshHostRole, SshFleetTarget[]> = {
    app: [],
    worker: [],
    web: [],
    cron: [],
  }

  const ssh = cloudConfig?.ssh
  const rawHosts: SshHostConfig[] = [
    ...(Array.isArray(cloudConfig?.hosts) ? cloudConfig.hosts : []),
    ...(Array.isArray(ssh?.hosts) ? ssh.hosts : []),
  ]

  const defaultHostKeyRaw = env.TS_CLOUD_SSH_HOST_KEY || ssh?.hostKey
  const defaultHostKey: SshHostKeyPolicy = defaultHostKeyRaw === 'accept-new' || defaultHostKeyRaw === 'insecure'
    ? defaultHostKeyRaw
    : 'pin'
  const defaultProfileRaw = env.TS_CLOUD_SSH_PROFILE || ssh?.profile
  const defaultProfile: SshProfile = defaultProfileRaw === 'raspberry-pi' ? 'raspberry-pi' : 'generic'

  const seen = new Set<string>()
  const all: SshFleetTarget[] = []

  for (const entry of rawHosts) {
    const host = entry?.host?.trim()
    if (!host)
      continue

    const user = entry.user || env.TS_CLOUD_SSH_USER || 'root'
    const configPort = Number(entry.port)
    const port = Number.isFinite(configPort) && configPort > 0 ? configPort : DEFAULT_SSH_PORT
    const role = normalizeSshRole(entry.role)
    const dedupeKey = `${host}:${port}:${role}`
    if (seen.has(dedupeKey))
      continue

    seen.add(dedupeKey)

    const key = entry.privateKeyPath || env.TS_CLOUD_SSH_KEY
    const hostKeyRaw = entry.hostKey || defaultHostKey
    const hostKey: SshHostKeyPolicy = hostKeyRaw === 'accept-new' || hostKeyRaw === 'insecure' ? hostKeyRaw : 'pin'
    const profile: SshProfile = entry.profile === 'raspberry-pi' ? 'raspberry-pi' : defaultProfile

    const target: SshFleetTarget = {
      host,
      user,
      port,
      identityFile: key ? expandHome(key, env) : undefined,
      profile,
      hostKey,
      role,
      ...(entry.name ? { name: entry.name } : {}),
    }

    all.push(target)
    byRole[role].push(target)
  }

  // Single-host env-var override fallback when no host array is declared.
  if (all.length === 0) {
    const single = resolveSshTarget(cloudConfig, env)

    if (single) {
      const target: SshFleetTarget = { ...single, role: 'app' }
      all.push(target)
      byRole.app.push(target)
    }
  }

  return { all, byRole }
}

/**
 * Plan a rolling deployment across a multi-host SSH fleet.
 *
 * Web and app hosts are updated first (in batches of `maxConcurrency`, default 1
 * for canary-safe zero-downtime rollout) with health-check URLs attached; once
 * serving nodes are healthy, worker and cron hosts roll next.
 */
export function planFleetRollingDeploy(
  targets: SshFleetTargets | readonly SshFleetTarget[],
  options: FleetRollingDeployOptions = {},
): FleetRollingDeployPlan {
  const maxConcurrency = Math.max(1, Math.floor(Number(options.maxConcurrency ?? 1) || 1))
  const list: SshFleetTarget[] = Array.isArray(targets) ? [...targets] : [...(targets as SshFleetTargets).all]

  const webAppHosts = list.filter(t => t.role === 'app' || t.role === 'web')
  const backgroundHosts = list.filter(t => t.role === 'worker' || t.role === 'cron')

  const resolveHealthUrl = (target: SshFleetTarget): string | undefined => {
    if (typeof options.healthCheckUrl === 'function')
      return options.healthCheckUrl(target)
    if (typeof options.healthCheckUrl === 'string' && options.healthCheckUrl.trim())
      return options.healthCheckUrl.trim()
    if (target.role === 'app' || target.role === 'web')
      return `http://${target.host}/up`

    return undefined
  }

  const batches: FleetDeployBatch[] = []
  let batchIndex = 0

  const chunkIntoBatches = (group: SshFleetTarget[], roleGroup: 'web-app' | 'background') => {
    for (let i = 0; i < group.length; i += maxConcurrency) {
      const slice = group.slice(i, i + maxConcurrency).map((target) => {
        const healthUrl = resolveHealthUrl(target)
        return {
          ...target,
          ...(healthUrl ? { healthCheckUrl: healthUrl } : {}),
        }
      })
      batches.push({
        index: batchIndex++,
        roleGroup,
        targets: slice,
      })
    }
  }

  chunkIntoBatches(webAppHosts, 'web-app')
  chunkIntoBatches(backgroundHosts, 'background')

  return {
    totalTargets: list.length,
    maxConcurrency,
    batches,
  }
}

/**
 * Verify post-cutover health with retries and automatically trigger rollback
 * when every retry fails, preventing a broken release from staying live.
 */
export async function verifyCutoverHealthWithRollback(
  options: CutoverHealthRollbackOptions,
): Promise<CutoverHealthRollbackResult> {
  const retries = Math.max(1, Math.floor(Number(options.retries ?? 3) || 3))
  const intervalMs = Math.max(0, Math.floor(Number(options.intervalMs ?? 1000) || 0))
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))

  let lastReason = 'Health check returned unhealthy'

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const result = await options.checkHealth(attempt)
      const ok = typeof result === 'boolean' ? result : Boolean(result?.ok)
      if (ok) {
        return {
          healthy: true,
          rolledBack: false,
          attempts: attempt,
        }
      }

      if (typeof result === 'object' && result) {
        const statusPart = result.status !== undefined ? `HTTP ${result.status}` : ''
        const msgPart = result.message ? result.message : ''
        lastReason = [statusPart, msgPart].filter(Boolean).join(': ') || lastReason
      }
      else {
        lastReason = `Health check failed on attempt ${attempt}`
      }
    }
    catch (err) {
      lastReason = err instanceof Error ? err.message : String(err)
    }

    if (attempt < retries && intervalMs > 0)
      await sleep(intervalMs)
  }

  try {
    await options.rollback(lastReason)
    return {
      healthy: false,
      rolledBack: true,
      attempts: retries,
      reason: lastReason,
    }
  }
  catch (err) {
    return {
      healthy: false,
      rolledBack: false,
      attempts: retries,
      reason: lastReason,
      rollbackError: err instanceof Error ? err.message : String(err),
    }
  }
}

export interface ExecuteFleetRollingDeployOptions {
  /** Deploy a single host target in the current batch. */
  deployTarget: (target: FleetDeployBatchTarget, batch: FleetDeployBatch) => Promise<void>
  /** Check post-cutover health for a serving host (`web` / `app` or any host with `healthCheckUrl`). */
  checkHealth?: (target: FleetDeployBatchTarget, attempt: number) => Promise<boolean | CutoverHealthCheckResult>
  /** Roll back a host whose post-cutover health check failed. */
  rollbackTarget?: (target: FleetDeployBatchTarget, reason: string) => Promise<void>
  /** Optional logger hooks for progress visibility. */
  onBatchStart?: (batch: FleetDeployBatch, totalBatches: number) => void
  onTargetHealthy?: (target: FleetDeployBatchTarget, attempts: number) => void
  retries?: number
  intervalMs?: number
  sleep?: (ms: number) => Promise<void>
}

export interface FleetTargetDeployOutcome {
  target: FleetDeployBatchTarget
  batchIndex: number
  health?: CutoverHealthRollbackResult
}

export interface ExecuteFleetRollingDeployResult {
  completedBatches: number
  outcomes: FleetTargetDeployOutcome[]
}

/**
 * Execute a multi-host rolling deploy plan batch by batch, respecting
 * `plan.maxConcurrency` and role ordering (`web-app` before `background`).
 *
 * After deploying each batch, every target with a `healthCheckUrl` is verified
 * via {@link verifyCutoverHealthWithRollback}. If any host fails health checks,
 * its rollback callback runs and rolling deployment halts before later batches
 * are touched.
 */
export async function executeFleetRollingDeploy(
  plan: FleetRollingDeployPlan,
  options: ExecuteFleetRollingDeployOptions,
): Promise<ExecuteFleetRollingDeployResult> {
  const outcomes: FleetTargetDeployOutcome[] = []
  let completedBatches = 0

  const defaultCheckHealth = async (target: FleetDeployBatchTarget): Promise<CutoverHealthCheckResult> => {
    const url = target.healthCheckUrl
    if (!url)
      return { ok: true }

    const response = await fetch(url, { headers: healthCheckHeaders(), signal: AbortSignal.timeout(5000) })
    return {
      ok: response.ok,
      status: response.status,
      message: response.ok ? undefined : response.statusText,
    }
  }

  for (const batch of plan.batches) {
    options.onBatchStart?.(batch, plan.batches.length)

    // Process each batch with concurrency bounded by plan.maxConcurrency.
    const batchSize = Math.max(1, plan.maxConcurrency)

    for (let offset = 0; offset < batch.targets.length; offset += batchSize) {
      const slice = batch.targets.slice(offset, offset + batchSize)
      const sliceOutcomes = await Promise.all(
        slice.map(async (target): Promise<FleetTargetDeployOutcome> => {
          await options.deployTarget(target, batch)

          if (!target.healthCheckUrl)
            return { target, batchIndex: batch.index }

          const health = await verifyCutoverHealthWithRollback({
            retries: options.retries ?? 3,
            intervalMs: options.intervalMs ?? 1000,
            sleep: options.sleep,
            checkHealth: attempt => (options.checkHealth ? options.checkHealth(target, attempt) : defaultCheckHealth(target)),
            rollback: async (reason) => {
              if (options.rollbackTarget)
                await options.rollbackTarget(target, reason)
            },
          })

          if (health.healthy)
            options.onTargetHealthy?.(target, health.attempts)

          return { target, batchIndex: batch.index, health }
        }),
      )

      outcomes.push(...sliceOutcomes)

      const failed = sliceOutcomes.find(entry => entry.health && !entry.health.healthy)

      if (failed && failed.health) {
        const label = failed.target.name ? `${failed.target.name} (${failed.target.host})` : failed.target.host
        const rollbackNote = failed.health.rolledBack
          ? 'automatic rollback completed'
          : failed.health.rollbackError
            ? `automatic rollback failed: ${failed.health.rollbackError}`
            : 'rollback was not completed'
        throw new Error(
          `Post-cutover health check failed for ${label} after ${failed.health.attempts} attempt(s) (${failed.health.reason ?? 'unhealthy'}); ${rollbackNote}. Halting remaining fleet batches.`,
        )
      }
    }

    completedBatches++
  }

  return { completedBatches, outcomes }
}

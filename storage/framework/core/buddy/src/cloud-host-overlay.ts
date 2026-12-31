import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

/**
 * Private host-specific overlay for `tsCloud` configuration (stacksjs/stacks#3083).
 *
 * Mirrors `cloud-tenants.ts`: box-specific details (firewall ports for shared
 * mail hosts, managed-service keyspaces, tenant persistent storage paths, host
 * filesystem monitors, and `cloud.attachTo`) belong to the operator rather than
 * a public repository.
 *
 * Sources are merged from lowest to highest precedence:
 *   1. `storage/cloud/host-overlay.json` (gitignored, project-local)
 *   2. `~/.config/stacks/host-overlay.json` (operator home)
 *   3. `$STACKS_PRIVATE_DIR/host-overlay.json` (explicit private directory)
 *   4. `STACKS_CLOUD_HOST_OVERLAY` (JSON object from CI secret)
 *
 * A missing file contributes nothing. Malformed JSON is reported in `warnings`
 * rather than aborting a deploy.
 */

const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export interface PrivateCloudOverlayOptions {
  env?: Record<string, string | undefined>
  cwd?: string
  home?: string
}

export interface PrivateComputeOverlay {
  firewall?: {
    enabled?: boolean
    allowedPorts?: number[]
  }
  managedServices?: Record<string, Record<string, unknown>>
  deploymentStorage?: {
    locks?: string[]
    dependentUnits?: string[]
  }
  persistentStorage?: {
    volume?: string
    migrateExisting?: boolean
    locks?: string[]
    deploymentLocks?: string[]
    paths?: Array<Record<string, unknown>>
  }
  monitoring?: {
    filesystems?: Array<string | Record<string, unknown>>
  }
  hostCleanup?: {
    schedule?: string
    paths?: Array<Record<string, unknown>>
  }
}

export interface PrivateCloudOverlay {
  cloud?: {
    attachTo?: string
  }
  notifications?: Record<string, unknown>
  infrastructure?: {
    compute?: PrivateComputeOverlay
  }
}

export interface ResolvedPrivateCloudOverlay {
  overlay: PrivateCloudOverlay | null
  sources: string[]
  warnings: string[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function sanitizeRecord(raw: Record<string, unknown>, env: Record<string, string | undefined>): Record<string, unknown> {
  const out: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(raw)) {
    if (BLOCKED_KEYS.has(key))
      continue

    out[key] = resolveEnvReferences(value, env)
  }

  return out
}

function resolveEnvReferences(value: unknown, env: Record<string, string | undefined>): unknown {
  if (Array.isArray(value))
    return value.map(item => resolveEnvReferences(item, env))

  if (isPlainObject(value)) {
    const keys = Object.keys(value).filter(k => !BLOCKED_KEYS.has(k))
    if (keys.length === 1 && keys[0] === 'env' && typeof value.env === 'string' && /^[A-Z0-9_]+$/i.test(value.env))
      return env[value.env] ?? ''

    return sanitizeRecord(value, env)
  }

  return value
}

function uniqueStrings(values: readonly unknown[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()

  for (const item of values) {
    if (typeof item !== 'string')
      continue

    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed))
      continue

    seen.add(trimmed)
    out.push(trimmed)
  }

  return out
}

function uniquePorts(values: readonly unknown[]): number[] {
  const seen = new Set<number>()

  for (const item of values) {
    if (typeof item === 'number' && Number.isInteger(item) && item >= 1 && item <= 65535)
      seen.add(item)
  }

  return [...seen].sort((a, b) => a - b)
}

function mergeKeyedRecords(
  base: readonly Record<string, unknown>[],
  incoming: readonly Record<string, unknown>[],
  keyFn: (entry: Record<string, unknown>) => string | null,
): Array<Record<string, unknown>> {
  const result = base.map(entry => ({ ...entry }))
  const indexByKey = new Map<string, number>()

  for (let i = 0; i < result.length; i++) {
    const key = keyFn(result[i]!)
    if (key)
      indexByKey.set(key, i)
  }

  for (const entry of incoming) {
    const key = keyFn(entry)

    if (key && indexByKey.has(key)) {
      const idx = indexByKey.get(key)!
      result[idx] = { ...result[idx], ...entry }
    }
    else {
      if (key)
        indexByKey.set(key, result.length)
      result.push({ ...entry })
    }
  }

  return result
}

function mergeFilesystems(
  base: readonly (string | Record<string, unknown>)[],
  incoming: readonly (string | Record<string, unknown>)[],
): Array<string | Record<string, unknown>> {
  const pathOf = (entry: string | Record<string, unknown>): string | null =>
    typeof entry === 'string' ? entry : typeof entry.path === 'string' ? entry.path : null

  const result: Array<string | Record<string, unknown>> = base.map(entry => typeof entry === 'string' ? entry : { ...entry })
  const indexByPath = new Map<string, number>()

  for (let i = 0; i < result.length; i++) {
    const p = pathOf(result[i]!)
    if (p)
      indexByPath.set(p, i)
  }

  for (const entry of incoming) {
    const p = pathOf(entry)
    const copy = typeof entry === 'string' ? entry : { ...entry }
    if (p && indexByPath.has(p))
      result[indexByPath.get(p)!] = copy
    else {
      if (p)
        indexByPath.set(p, result.length)
      result.push(copy)
    }
  }

  return result
}

function mergeManagedServices(
  base: Record<string, Record<string, unknown>>,
  incoming: Record<string, Record<string, unknown>>,
): Record<string, Record<string, unknown>> {
  const merged: Record<string, Record<string, unknown>> = { ...base }

  for (const [serviceName, svc] of Object.entries(incoming)) {
    if (BLOCKED_KEYS.has(serviceName) || !isPlainObject(svc))
      continue

    const existing = isPlainObject(merged[serviceName]) ? merged[serviceName] : {}
    const next: Record<string, unknown> = { ...existing, ...svc }

    if (Array.isArray(existing.keyspaces) || Array.isArray(svc.keyspaces)) {
      const baseKs = Array.isArray(existing.keyspaces) ? existing.keyspaces.filter(isPlainObject) : []
      const incKs = Array.isArray(svc.keyspaces) ? svc.keyspaces.filter(isPlainObject) : []
      next.keyspaces = mergeKeyedRecords(baseKs, incKs, entry => typeof entry.name === 'string' ? entry.name : null)
    }

    merged[serviceName] = next
  }

  return merged
}

function mergeCompute(base: PrivateComputeOverlay, incoming: PrivateComputeOverlay): PrivateComputeOverlay {
  const next: PrivateComputeOverlay = { ...base }

  if (incoming.firewall && isPlainObject(incoming.firewall)) {
    const prev = base.firewall ?? {}
    const ports = uniquePorts([...(prev.allowedPorts ?? []), ...(incoming.firewall.allowedPorts ?? [])])
    next.firewall = {
      ...prev,
      ...(incoming.firewall.enabled !== undefined ? { enabled: Boolean(incoming.firewall.enabled) } : {}),
      ...(ports.length > 0 ? { allowedPorts: ports } : {}),
    }
  }

  if (incoming.managedServices && isPlainObject(incoming.managedServices)) {
    next.managedServices = mergeManagedServices(base.managedServices ?? {}, incoming.managedServices)
  }

  if (incoming.deploymentStorage && isPlainObject(incoming.deploymentStorage)) {
    const prev = base.deploymentStorage ?? {}
    const locks = uniqueStrings([...(prev.locks ?? []), ...(incoming.deploymentStorage.locks ?? [])])
    const dependentUnits = uniqueStrings([...(prev.dependentUnits ?? []), ...(incoming.deploymentStorage.dependentUnits ?? [])])
    next.deploymentStorage = {
      ...prev,
      ...(locks.length > 0 ? { locks } : {}),
      ...(dependentUnits.length > 0 ? { dependentUnits } : {}),
    }
  }

  if (incoming.persistentStorage && isPlainObject(incoming.persistentStorage)) {
    const prev = base.persistentStorage ?? {}
    const locks = uniqueStrings([...(prev.locks ?? []), ...(incoming.persistentStorage.locks ?? [])])
    const deploymentLocks = uniqueStrings([...(prev.deploymentLocks ?? []), ...(incoming.persistentStorage.deploymentLocks ?? [])])
    const paths = mergeKeyedRecords(
      (prev.paths ?? []).filter(isPlainObject),
      (incoming.persistentStorage.paths ?? []).filter(isPlainObject),
      entry => typeof entry.path === 'string' ? entry.path : null,
    )
    next.persistentStorage = {
      ...prev,
      ...(incoming.persistentStorage.volume !== undefined ? { volume: incoming.persistentStorage.volume } : {}),
      ...(incoming.persistentStorage.migrateExisting !== undefined ? { migrateExisting: incoming.persistentStorage.migrateExisting } : {}),
      ...(locks.length > 0 ? { locks } : {}),
      ...(deploymentLocks.length > 0 ? { deploymentLocks } : {}),
      ...(paths.length > 0 ? { paths } : {}),
    }
  }

  if (incoming.monitoring && isPlainObject(incoming.monitoring) && Array.isArray(incoming.monitoring.filesystems)) {
    const prev = base.monitoring ?? {}
    next.monitoring = {
      ...prev,
      filesystems: mergeFilesystems(prev.filesystems ?? [], incoming.monitoring.filesystems),
    }
  }

  if (incoming.hostCleanup && isPlainObject(incoming.hostCleanup)) {
    const prev = base.hostCleanup ?? {}
    const paths = mergeKeyedRecords(
      (prev.paths ?? []).filter(isPlainObject),
      (incoming.hostCleanup.paths ?? []).filter(isPlainObject),
      entry => typeof entry.path === 'string' ? `${entry.path}:${String(entry.pattern ?? '')}` : null,
    )
    next.hostCleanup = {
      ...prev,
      ...(incoming.hostCleanup.schedule !== undefined ? { schedule: incoming.hostCleanup.schedule } : {}),
      ...(paths.length > 0 ? { paths } : {}),
    }
  }

  return next
}

function mergeOverlays(base: PrivateCloudOverlay, incoming: PrivateCloudOverlay): PrivateCloudOverlay {
  const next: PrivateCloudOverlay = { ...base }

  if (incoming.cloud?.attachTo && typeof incoming.cloud.attachTo === 'string' && incoming.cloud.attachTo.trim()) {
    next.cloud = { ...base.cloud, attachTo: incoming.cloud.attachTo.trim() }
  }

  if (incoming.notifications && isPlainObject(incoming.notifications)) {
    next.notifications = { ...base.notifications, ...incoming.notifications }
  }

  if (incoming.infrastructure?.compute && isPlainObject(incoming.infrastructure.compute)) {
    next.infrastructure = {
      ...base.infrastructure,
      compute: mergeCompute(base.infrastructure?.compute ?? {}, incoming.infrastructure.compute),
    }
  }

  return next
}

function normalizeOverlay(raw: unknown, env: Record<string, string | undefined>): PrivateCloudOverlay | null {
  if (!isPlainObject(raw))
    return null

  const clean = sanitizeRecord(raw, env)
  const overlay: PrivateCloudOverlay = {}
  if (isPlainObject(clean.cloud) && typeof clean.cloud.attachTo === 'string' && clean.cloud.attachTo.trim())
    overlay.cloud = { attachTo: clean.cloud.attachTo.trim() }
  if (isPlainObject(clean.notifications))
    overlay.notifications = clean.notifications
  if (isPlainObject(clean.infrastructure) && isPlainObject(clean.infrastructure.compute))
    overlay.infrastructure = { compute: clean.infrastructure.compute as PrivateComputeOverlay }
  return Object.keys(overlay).length > 0 ? overlay : null
}

/** Where private host-overlay files may live, listed from highest to lowest file precedence. */
export function privateCloudOverlayFiles(options: PrivateCloudOverlayOptions = {}): string[] {
  const env = options.env ?? process.env
  const files: string[] = []
  if (env.STACKS_PRIVATE_DIR)
    files.push(join(env.STACKS_PRIVATE_DIR, 'host-overlay.json'))
  files.push(join(options.home ?? homedir(), '.config', 'stacks', 'host-overlay.json'))
  files.push(join(options.cwd ?? process.cwd(), 'storage', 'cloud', 'host-overlay.json'))
  return files
}

/** Resolve and merge private host-specific cloud config overlays from files and `STACKS_CLOUD_HOST_OVERLAY`. */
export function resolvePrivateCloudOverlay(options: PrivateCloudOverlayOptions = {}): ResolvedPrivateCloudOverlay {
  const env = options.env ?? process.env
  const sources: string[] = []
  const warnings: string[] = []
  let merged: PrivateCloudOverlay | null = null

  // Read lowest-precedence file first so higher-precedence files override it.
  for (const filePath of [...privateCloudOverlayFiles(options)].reverse()) {
    if (!existsSync(filePath))
      continue

    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      const normalized = normalizeOverlay(parsed, env)

      if (normalized) {
        merged = merged ? mergeOverlays(merged, normalized) : normalized
        sources.push(filePath)
      }
    }
    catch (err) {
      warnings.push(`Ignoring malformed private cloud overlay ${filePath}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const rawEnv = env.STACKS_CLOUD_HOST_OVERLAY?.trim()

  if (rawEnv) {
    try {
      const parsed = JSON.parse(rawEnv) as unknown
      const normalized = normalizeOverlay(parsed, env)

      if (normalized) {
        merged = merged ? mergeOverlays(merged, normalized) : normalized
        sources.push('env:STACKS_CLOUD_HOST_OVERLAY')
      }
    }
    catch (err) {
      warnings.push(`Ignoring malformed STACKS_CLOUD_HOST_OVERLAY: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return { overlay: merged, sources, warnings }
}

/** Apply a resolved private host overlay onto a loaded `tsCloud` config without mutating the input. */
export function applyPrivateCloudOverlay<T extends Record<string, unknown>>(
  tsCloud: T,
  overlay: PrivateCloudOverlay | null,
): T {
  if (!overlay)
    return tsCloud

  const next: Record<string, unknown> = { ...tsCloud }

  if (overlay.cloud?.attachTo) {
    const baseCloud = (tsCloud.cloud && typeof tsCloud.cloud === 'object' ? tsCloud.cloud : {}) as Record<string, unknown>
    next.cloud = { ...baseCloud, attachTo: overlay.cloud.attachTo }
  }

  if (overlay.notifications) {
    const baseNotifications = (tsCloud.notifications && typeof tsCloud.notifications === 'object' ? tsCloud.notifications : {}) as Record<string, unknown>
    next.notifications = { ...baseNotifications, ...overlay.notifications }
  }

  if (overlay.infrastructure?.compute) {
    const baseInfra = (tsCloud.infrastructure && typeof tsCloud.infrastructure === 'object' ? tsCloud.infrastructure : {}) as Record<string, unknown>
    const baseCompute = (baseInfra.compute && typeof baseInfra.compute === 'object' ? baseInfra.compute : {}) as Record<string, unknown>
    const mergedCompute = mergeCompute(baseCompute as PrivateComputeOverlay, overlay.infrastructure.compute)
    next.infrastructure = {
      ...baseInfra,
      compute: { ...baseCompute, ...mergedCompute },
    }
  }

  return next as T
}

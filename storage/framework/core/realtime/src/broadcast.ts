import type { BroadcastEvent, ChannelType } from 'ts-broadcasting'
import type { BroadcastRegistry } from './index'
import process from 'node:process'
import { log } from '@stacksjs/logging'
import { getServer } from './server-instance'

interface BroadcastFileCacheEntry {
  files: string[]
  scannedAt: number
}

const BROADCAST_CACHE_DEV_TTL_MS = 2_000
const broadcastFileCache = new Map<string, BroadcastFileCacheEntry>()

/** Clear cached broadcast file scan results (for tests or HMR). */
export function clearBroadcastFileCache(): void {
  broadcastFileCache.clear()
}

function isProductionBroadcastEnv(): boolean {
  const env = (process.env.APP_ENV || process.env.NODE_ENV || '').trim().toLowerCase()
  return env === 'production' || env === 'prod' || env === 'live'
}

async function scanBroadcastFiles(appDir: string, forceRefresh = false): Promise<string[]> {
  const now = Date.now()
  const cached = broadcastFileCache.get(appDir)

  if (!forceRefresh && cached) {
    if (isProductionBroadcastEnv() || (now - cached.scannedAt) < BROADCAST_CACHE_DEV_TTL_MS)
      return cached.files
  }

  const bun = await import('bun')

  try {
    const glob = new bun.Glob('Broadcasts/**/*.ts')
    const files = [...glob.scanSync({ cwd: appDir, absolute: true })]
    broadcastFileCache.set(appDir, { files, scannedAt: now })
    return files
  }
  catch (error) {
    throw new Error(`Failed to scan broadcast files: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Broadcast name with autocomplete from augmented `BroadcastRegistry`. */
// eslint-disable-next-line ts/no-empty-object-type
export type BroadcastName = (keyof BroadcastRegistry & string) | (string & {})

/** Payload type for a registered broadcast name, or `unknown` when unregistered. */
export type BroadcastPayload<TName extends string> =
  TName extends keyof BroadcastRegistry ? BroadcastRegistry[TName] : unknown

export interface BroadcastInstance<TPayload = unknown> {
  channel?: () => string | readonly string[]
  broadcastOn?: () => string | readonly string[]
  event?: () => string
  broadcastAs?: () => string
  data?: () => TPayload
  broadcastWith?: () => TPayload
  handle?: (payload?: TPayload) => Promise<void> | void
}

/**
 * Stacks Broadcast class for backward compatibility
 * Wraps ts-broadcasting's BroadcastServer
 */
export class Broadcast {
  /**
   * Connect to the realtime service
   */
  async connect(): Promise<void> {
    // No-op - connection is managed by BroadcastServer
  }

  /**
   * Disconnect from the realtime service
   */
  async disconnect(): Promise<void> {
    // No-op - disconnection is managed by BroadcastServer
  }

  /**
   * Subscribe to a channel
   */
  subscribe<TPayload = unknown>(channel: string, callback: (data: TPayload) => void): void {
    // Subscription is client-side, not server-side
    // This is handled by BroadcastClient
    log.warn('Broadcast.subscribe() is a client-side operation. Use BroadcastClient instead.')
  }

  /**
   * Unsubscribe from a channel
   */
  unsubscribe(channel: string): void {
    // Unsubscription is client-side, not server-side
    log.warn('Broadcast.unsubscribe() is a client-side operation. Use BroadcastClient instead.')
  }

  /**
   * Broadcast an event to a channel
   *
   * Goes through `server.broadcast()` like every other API: the server
   * skips serializing a frame for a channel nobody on it is subscribed
   * to, and the replay buffer records the message (when configured) via
   * the hook `setServer()` installs.
   */
  broadcast<TPayload = unknown>(channel: string, event: string, data?: TPayload, type: ChannelType = 'public'): void {
    const server = getServer()

    if (!server) {
      log.warn('Broadcast server not initialized')
      return
    }

    const baseChannel = channel.replace(/^(?:private|presence)-/, '')
    let channelName = channel

    if (type === 'private') {
      channelName = `private-${baseChannel}`
    }
    else if (type === 'presence') {
      channelName = `presence-${baseChannel}`
    }

    try {
      const maybePromise = server.broadcast(channelName, event, data) as unknown

      if (maybePromise && typeof (maybePromise as Promise<unknown>).catch === 'function') {
        ;(maybePromise as Promise<unknown>).catch((err) => {
          log.error(`[Broadcast] Failed to broadcast event '${event}' to channel '${channelName}':`, err)
        })
      }
    }
    catch (err) {
      log.error(`[Broadcast] Failed to broadcast event '${event}' to channel '${channelName}':`, err)
    }
  }

  /**
   * Check if connected to the realtime service
   */
  isConnected(): boolean {
    return getServer() !== null
  }
}

/**
 * Run a broadcast from a broadcast file
 *
 * @example
 * await runBroadcast('OrderCreated', { orderId: 123 })
 */
export async function runBroadcast<K extends keyof BroadcastRegistry & string>(
  name: K,
  ...rest: undefined extends BroadcastRegistry[K] ? [payload?: BroadcastRegistry[K]] : [payload: BroadcastRegistry[K]]
): Promise<void>
export async function runBroadcast<TPayload = unknown>(name: BroadcastName, payload?: TPayload): Promise<void>

export async function runBroadcast(name: string, payload?: unknown): Promise<void> {
  // Dynamically import path utilities to avoid build-time issues
  const { appPath } = await import('@stacksjs/path')
  const appDir = appPath()
  const root = appPath('Broadcasts')
  const nameOf = (file: string): string => file.slice(root.length + 1, -'.ts'.length).split('\\').join('/')

  const resolveCandidates = (files: string[]): string[] => {
    const exact = files.filter(file => nameOf(file) === name)
    const byBasename = name.includes('/') ? [] : files.filter(file => nameOf(file).split('/').pop() === name)
    return exact.length > 0 ? exact : byBasename
  }

  let broadcastFiles = await scanBroadcastFiles(appDir, false)
  let candidates = resolveCandidates(broadcastFiles)

  // In non-production, if a cache hit missed a newly added file, re-scan once before failing.
  if (candidates.length === 0 && !isProductionBroadcastEnv()) {
    broadcastFiles = await scanBroadcastFiles(appDir, true)
    candidates = resolveCandidates(broadcastFiles)
  }

  if (candidates.length > 1)
    throw new Error(`Broadcast ${name} is ambiguous: ${candidates.map(nameOf).join(', ')}. Name it by its path under app/Broadcasts.`)

  const broadcastFile = candidates[0]
  if (!broadcastFile)
    throw new Error(`Broadcast ${name} not found`)

  let broadcastModule: { default?: BroadcastInstance }

  try {
    broadcastModule = await import(broadcastFile) as { default?: BroadcastInstance }
  }
  catch (error) {
    throw new Error(`Failed to import broadcast '${name}': ${error instanceof Error ? error.message : String(error)}`)
  }

  const instance = broadcastModule.default as BroadcastInstance

  // Handle using handle() method
  if (instance.handle) {
    await instance.handle(payload)
    return
  }

  // Handle using BroadcastEvent-like interface
  const server = getServer()
  if (!server) {
    throw new Error('Broadcast server not initialized')
  }

  const channels = instance.broadcastOn?.() || instance.channel?.() || []
  const channelList = typeof channels === 'string' ? channels : [...channels]
  const eventName = instance.broadcastAs?.() || instance.event?.() || name
  const data = instance.broadcastWith?.() || instance.data?.() || payload

  // Convert to BroadcastEvent and broadcast
  const event: BroadcastEvent = {
    shouldBroadcast: () => true,
    broadcastOn: () => channelList,
    broadcastAs: () => eventName,
    broadcastWith: () => data as Record<string, unknown>,
  }

  await server.broadcaster.broadcast(event)
}

/**
 * Alias for runBroadcast.
 *
 * @example
 * await broadcast('OrderCreated', { orderId: 123 })
 */
export async function broadcast<K extends keyof BroadcastRegistry & string>(
  name: K,
  ...rest: undefined extends BroadcastRegistry[K] ? [payload?: BroadcastRegistry[K]] : [payload: BroadcastRegistry[K]]
): Promise<void>
export async function broadcast<TPayload = unknown>(name: BroadcastName, payload?: TPayload): Promise<void>

export async function broadcast(name: string, payload?: unknown): Promise<void> {
  // Validate the event name eagerly — empty / non-string names go through
  // ts-broadcasting and surface as confusing wire-format errors deep
  // inside the channel multiplexer instead of where the bug originated.
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new Error('[realtime] broadcast() requires a non-empty event name')
  }

  await runBroadcast(name, payload)
}

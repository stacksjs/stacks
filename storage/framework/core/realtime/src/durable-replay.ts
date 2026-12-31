import type { DurableReplayStore, MemoryDurableReplayOptions, PreparedAppend, ReplayState } from './durable-replay-contract'
import { channelName, DurableReplayError, prepareAppend, readInput, replayOptions, replayPage } from './durable-replay-contract'

export type { DurableReplayAppend, DurableReplayCursor, DurableReplayErrorCode, DurableReplayGap, DurableReplayMessage, DurableReplayOptions, DurableReplayPage, DurableReplayRead, DurableReplayStore, MemoryDurableReplayOptions } from './durable-replay-contract'
export { DurableReplayError } from './durable-replay-contract'

/** Default upper bound on distinct channels retained in memory by {@link createMemoryDurableReplayStore}. */
export const DEFAULT_MAX_DURABLE_REPLAY_CHANNELS = 10_000

type ChannelEntry = ReplayState & { entries: (PreparedAppend & { seq: number, ts: number })[] }

/** Deterministic in-memory fake for the durable contract with bounded channel retention. */
export function createMemoryDurableReplayStore(
  options: MemoryDurableReplayOptions = {},
): DurableReplayStore & { readonly channelCount: number } {
  const configuration = replayOptions(options, options.incarnation)
  const maxChannels = options.maxChannels ?? DEFAULT_MAX_DURABLE_REPLAY_CHANNELS
  if (!Number.isSafeInteger(maxChannels) || maxChannels < 1)
    throw new TypeError('Replay maxChannels must be a positive safe integer')

  const channels = new Map<string, ChannelEntry>()

  function pruneChannelEntries(value: ChannelEntry, now: number): void {
    const cutoffTs = now - configuration.policy.ttlMs
    let maxPruned = Math.max(value.prunedThrough, value.highWaterMark - configuration.policy.maxEvents)

    for (let i = 0; i < value.entries.length; i++) {
      const entry = value.entries[i]!
      if (entry.ts <= cutoffTs && entry.seq > maxPruned)
        maxPruned = entry.seq
    }

    value.prunedThrough = maxPruned
    let firstKeep = 0
    while (firstKeep < value.entries.length && value.entries[firstKeep]!.seq <= maxPruned)
      firstKeep++
    if (firstKeep > 0)
      value.entries = value.entries.slice(firstKeep)
  }

  function isIdleEmpty(value: ChannelEntry, now: number): boolean {
    if (value.entries.length > 0)
      return false

    return value.highWaterMark === 0 || value.lastRecordedAt <= now - configuration.policy.ttlMs
  }

  function evictIdleAndOverflow(protectedChannel?: string): void {
    const now = configuration.now()

    // First pass: drop other channels whose entries have all expired past TTL or were never written.
    for (const [key, entry] of channels) {
      if (key === protectedChannel)
        continue

      const effectiveNow = Math.max(now, entry.lastRecordedAt)
      pruneChannelEntries(entry, effectiveNow)
      if (isIdleEmpty(entry, effectiveNow))
        channels.delete(key)
    }

    // Second pass: if still at/over cap before inserting a new channel, evict oldest (LRU) channels.
    const limit = protectedChannel === undefined ? maxChannels : Math.max(0, maxChannels - 1)

    if (channels.size > limit) {
      for (const key of channels.keys()) {
        if (channels.size <= limit)
          break
        if (key === protectedChannel)
          continue

        channels.delete(key)
      }
    }
  }

  function state(channel: string, createIfMissing = true): ChannelEntry {
    channelName(channel)
    let value = channels.get(channel)

    if (value) {
      // Refresh LRU order on access
      channels.delete(channel)
      channels.set(channel, value)
    }
    else {
      value = {
        incarnation: configuration.newIncarnation(),
        highWaterMark: 0,
        prunedThrough: 0,
        lastRecordedAt: 0,
        entries: [],
      }

      if (createIfMissing) {
        if (channels.size >= maxChannels)
          evictIdleAndOverflow(channel)
        channels.set(channel, value)
      }
    }

    const now = Math.max(configuration.now(), value.lastRecordedAt)
    pruneChannelEntries(value, now)
    return value
  }

  return {
    get channelCount(): number {
      return channels.size
    },
    async append(input) {
      const prepared = prepareAppend(input, configuration.policy)
      const value = state(prepared.channel, true)
      const prior = value.entries.find(entry => entry.operationKey === prepared.operationKey)
      if (prior && prior.fingerprint !== prepared.fingerprint)
        throw new DurableReplayError('replay_idempotency_conflict', 'Operation ID was used with different event data')
      if (value.highWaterMark === Number.MAX_SAFE_INTEGER && !prior)
        throw new DurableReplayError('replay_sequence_exhausted', 'Channel sequence is exhausted')

      const entry = prior ?? { ...prepared, seq: value.highWaterMark + 1, ts: Math.max(configuration.now(), value.lastRecordedAt) }

      if (!prior) {
        value.highWaterMark = entry.seq
        value.lastRecordedAt = entry.ts
        value.entries.push(entry)
        pruneChannelEntries(value, entry.ts)
      }

      return {
        message: { seq: entry.seq, ts: entry.ts, event: entry.event, data: JSON.parse(entry.payload) },
        cursor: { incarnation: value.incarnation, seq: entry.seq },
        duplicate: !!prior,
      }
    },
    async replay(input) {
      const read = readInput(input)
      const value = state(input.channel, false)
      const messages = value.entries
        .filter(entry => entry.seq > (read.after?.seq ?? 0))
        .slice(0, read.limit)
        .map(entry => ({ seq: entry.seq, ts: entry.ts, event: entry.event, data: JSON.parse(entry.payload) }))
      return replayPage(value, read.after, messages, configuration.policy.maxReplayBytes)
    },
    async prune(channel) {
      const value = state(channel, false)
      const result = {
        prunedThrough: value.prunedThrough,
        head: { incarnation: value.incarnation, seq: value.highWaterMark },
      }
      const now = Math.max(configuration.now(), value.lastRecordedAt)
      if (channels.has(channel) && isIdleEmpty(value, now))
        channels.delete(channel)
      return result
    },
  }
}

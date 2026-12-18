import { createHash } from 'node:crypto'

export interface KeyTransparencyEntry {
  epoch: number
  entityId: string
  publicKeySha256: string
  action: 'register' | 'rotate' | 'revoke'
  actor: string
  recordedAt: string
  previousEntryHash: string
  entryHash: string
}

export interface KeyHistoryVerification {
  valid: boolean
  epochCount: number
  latestEpoch: number
  equivocationDetected: boolean
  brokenAtEpoch?: number
}

function hashEntry(base: Omit<KeyTransparencyEntry, 'entryHash'>): string {
  return createHash('sha256').update(JSON.stringify(base)).digest('hex')
}

export interface KeyTransparencyLog {
  append: (input: {
    entityId: string
    publicKeyPemOrFingerprint: string
    action: KeyTransparencyEntry['action']
    actor: string
    nowMs?: number
  }) => KeyTransparencyEntry
  verifyKeyHistory: (trustedAnchor?: { epoch: number, entryHash: string }) => KeyHistoryVerification
  currentKeyFor: (entityId: string) => KeyTransparencyEntry | null
  allEntries: () => KeyTransparencyEntry[]
}

export function createKeyTransparencyLog(initialEntries: KeyTransparencyEntry[] = []): KeyTransparencyLog {
  const entries: KeyTransparencyEntry[] = [...initialEntries]

  function append(input: {
    entityId: string
    publicKeyPemOrFingerprint: string
    action: KeyTransparencyEntry['action']
    actor: string
    nowMs?: number
  }): KeyTransparencyEntry {
    const prev = entries.length > 0 ? entries[entries.length - 1]! : null
    const publicKeySha256 = /^[a-f0-9]{64}$/i.test(input.publicKeyPemOrFingerprint.trim())
      ? input.publicKeyPemOrFingerprint.trim().toLowerCase()
      : createHash('sha256').update(input.publicKeyPemOrFingerprint.trim(), 'utf8').digest('hex')

    const base: Omit<KeyTransparencyEntry, 'entryHash'> = {
      epoch: (prev?.epoch ?? 0) + 1,
      entityId: input.entityId.trim(),
      publicKeySha256,
      action: input.action,
      actor: input.actor.trim(),
      recordedAt: new Date(input.nowMs ?? Date.now()).toISOString(),
      previousEntryHash: prev?.entryHash ?? 'GENESIS',
    }
    const entry: KeyTransparencyEntry = { ...base, entryHash: hashEntry(base) }
    entries.push(entry)
    return entry
  }

  function verifyKeyHistory(trustedAnchor?: { epoch: number, entryHash: string }): KeyHistoryVerification {
    let expectedPrev = 'GENESIS'
    let equivocationDetected = false

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!
      if (e.epoch !== i + 1 || e.previousEntryHash !== expectedPrev) {
        return { valid: false, epochCount: entries.length, latestEpoch: entries[entries.length - 1]?.epoch ?? 0, equivocationDetected: true, brokenAtEpoch: e.epoch }
      }
      const { entryHash, ...base } = e
      if (hashEntry(base) !== entryHash) {
        return { valid: false, epochCount: entries.length, latestEpoch: entries[entries.length - 1]?.epoch ?? 0, equivocationDetected: true, brokenAtEpoch: e.epoch }
      }
      if (trustedAnchor && e.epoch === trustedAnchor.epoch && e.entryHash !== trustedAnchor.entryHash) {
        equivocationDetected = true
      }
      expectedPrev = entryHash
    }

    if (trustedAnchor && trustedAnchor.epoch > entries.length) {
      equivocationDetected = true
    }

    return {
      valid: !equivocationDetected,
      epochCount: entries.length,
      latestEpoch: entries[entries.length - 1]?.epoch ?? 0,
      equivocationDetected,
    }
  }

  function currentKeyFor(entityId: string): KeyTransparencyEntry | null {
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i]!.entityId === entityId) return entries[i]!
    }
    return null
  }

  return {
    append,
    verifyKeyHistory,
    currentKeyFor,
    allEntries: () => [...entries],
  }
}

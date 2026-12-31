import { createHash, createHmac, randomUUID } from 'node:crypto'

export type ConsentLawfulBasis = 'consent' | 'contract' | 'legal_obligation' | 'vital_interests' | 'legitimate_interest'

export interface ConsentRecord {
  id: string
  subjectId: string
  purpose: string
  policyVersion: string
  policyTextHash: string
  lawfulBasis: ConsentLawfulBasis
  granted: boolean
  actor: string
  recordedAt: string
  previousHash: string
  entryHash: string
  metadata?: Record<string, unknown>
}

export interface RecordConsentInput {
  subjectId: string
  purpose: string
  policyVersion: string
  policyTextHash: string
  lawfulBasis?: ConsentLawfulBasis
  granted: boolean
  actor?: string
  metadata?: Record<string, unknown>
  nowMs?: number
}

export interface ConsentProofExport {
  subjectId: string
  generatedAt: string
  records: ConsentRecord[]
  chainValid: boolean
  signature: string
}

function hashConsentEntry(payload: Omit<ConsentRecord, 'entryHash'>): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex')
}

export interface ConsentLedger {
  recordConsent: (input: RecordConsentInput) => ConsentRecord
  latestConsent: (subjectId: string, purpose: string) => ConsentRecord | null
  hasValidConsent: (subjectId: string, purpose: string, requiredPolicyVersion?: string) => boolean
  verifyChain: () => boolean
  listSubjectConsents: (subjectId: string) => ConsentRecord[]
  exportConsentProof: (subjectId: string, signingKey: string, nowMs?: number) => ConsentProofExport
  allRecords: () => ConsentRecord[]
}

export function createConsentLedger(initialRecords: ConsentRecord[] = []): ConsentLedger {
  const records: ConsentRecord[] = [...initialRecords]

  function recordConsent(input: RecordConsentInput): ConsentRecord {
    const previousHash = records.length > 0 ? records[records.length - 1]!.entryHash : 'GENESIS'
    const base: Omit<ConsentRecord, 'entryHash'> = {
      id: `cns_${randomUUID().slice(0, 12)}`,
      subjectId: input.subjectId.trim(),
      purpose: input.purpose.trim(),
      policyVersion: input.policyVersion.trim(),
      policyTextHash: input.policyTextHash.trim(),
      lawfulBasis: input.lawfulBasis ?? 'consent',
      granted: Boolean(input.granted),
      actor: (input.actor ?? input.subjectId).trim(),
      recordedAt: new Date(input.nowMs ?? Date.now()).toISOString(),
      previousHash,
      ...(input.metadata ? { metadata: input.metadata } : {}),
    }
    const entryHash = hashConsentEntry(base)
    const entry: ConsentRecord = { ...base, entryHash }
    records.push(entry)
    return entry
  }

  function latestConsent(subjectId: string, purpose: string): ConsentRecord | null {
    for (let i = records.length - 1; i >= 0; i--) {
      const r = records[i]!
      if (r.subjectId === subjectId && r.purpose === purpose) {
        return r
      }
    }

    return null
  }

  function hasValidConsent(subjectId: string, purpose: string, requiredPolicyVersion?: string): boolean {
    const latest = latestConsent(subjectId, purpose)
    if (!latest || !latest.granted) return false
    if (requiredPolicyVersion && latest.policyVersion !== requiredPolicyVersion) return false

    return true
  }

  function verifyChain(): boolean {
    let expectedPrev = 'GENESIS'

    for (const r of records) {
      if (r.previousHash !== expectedPrev) return false

      const { entryHash, ...base } = r
      if (hashConsentEntry(base) !== entryHash) return false

      expectedPrev = entryHash
    }

    return true
  }

  function listSubjectConsents(subjectId: string): ConsentRecord[] {
    return records.filter(r => r.subjectId === subjectId)
  }

  function exportConsentProof(subjectId: string, signingKey: string, nowMs = Date.now()): ConsentProofExport {
    const subjectRecords = listSubjectConsents(subjectId)
    const generatedAt = new Date(nowMs).toISOString()
    const chainValid = verifyChain()
    const body = JSON.stringify({ subjectId, generatedAt, records: subjectRecords, chainValid })
    const signature = createHmac('sha256', signingKey).update(body).digest('hex')
    return {
      subjectId,
      generatedAt,
      records: subjectRecords,
      chainValid,
      signature,
    }
  }

  return {
    recordConsent,
    latestConsent,
    hasValidConsent,
    verifyChain,
    listSubjectConsents,
    exportConsentProof,
    allRecords: () => [...records],
  }
}

import type { SqliteKvStore } from './sqlite-store'
import { createHash } from 'node:crypto'

/**
 * Tamper-evident hash-chained Lot Traceability Ledger backed by `SqliteKvStore`.
 *
 * Supports EU Regulation (EC) 178/2002 food-safety traceability ("one step back,
 * one step forward"), pharmaceutical cold-chain custody, and manufacturing lot
 * provenance with deterministic SHA-256 verification.
 */

export interface LotTraceEvent<TPayload = Record<string, unknown>> {
  step: number
  tenantId: string
  lotCode: string
  stage: string
  payload: TPayload
  timestamp: string
  previousHash: string
  eventHash: string
}

function computeLotEventHash<TPayload>(event: Omit<LotTraceEvent<TPayload>, 'eventHash'>): string {
  return createHash('sha256')
    .update(JSON.stringify({
      step: event.step,
      tenantId: event.tenantId,
      lotCode: event.lotCode,
      stage: event.stage,
      payload: event.payload,
      timestamp: event.timestamp,
      previousHash: event.previousHash,
    }))
    .digest('hex')
}

export function createLotTraceabilityChain(
  kv: SqliteKvStore,
  options: { namespace?: string } = {},
) {
  const namespace = options.namespace ?? 'lot_traceability_chain'

  function storageKey(tenantId: string | number, lotCode: string): string {
    return `${String(tenantId)}::${lotCode.trim().toUpperCase()}`
  }

  return {
    appendEvent<TPayload = Record<string, unknown>>(
      tenantId: string | number,
      lotCode: string,
      stage: string,
      payload: TPayload,
      nowMs = Date.now(),
    ): LotTraceEvent<TPayload> {
      const normalizedLot = lotCode.trim().toUpperCase().replace(/[^A-Z0-9._-]/g, '').slice(0, 64)
      if (!normalizedLot)
        throw new Error('Invalid lotCode')
      const key = storageKey(tenantId, normalizedLot)
      const list = kv.get<LotTraceEvent<TPayload>[]>(namespace, key, nowMs) ?? []
      const prev = list[list.length - 1]
      const body: Omit<LotTraceEvent<TPayload>, 'eventHash'> = {
        step: (prev?.step ?? 0) + 1,
        tenantId: String(tenantId),
        lotCode: normalizedLot,
        stage: stage.trim().slice(0, 64),
        payload,
        timestamp: new Date(nowMs).toISOString(),
        previousHash: prev?.eventHash ?? 'GENESIS',
      }
      const event: LotTraceEvent<TPayload> = { ...body, eventHash: computeLotEventHash(body) }
      kv.set(namespace, key, [...list, event], null, nowMs)
      return event
    },

    getLotHistory<TPayload = Record<string, unknown>>(
      tenantId: string | number,
      lotCode: string,
      nowMs = Date.now(),
    ): LotTraceEvent<TPayload>[] {
      return kv.get<LotTraceEvent<TPayload>[]>(namespace, storageKey(tenantId, lotCode), nowMs) ?? []
    },

    verifyLotChain(
      tenantId: string | number,
      lotCode: string,
      nowMs = Date.now(),
    ): { valid: boolean, steps: number, brokenAtStep?: number, tipHash: string | null } {
      const list = kv.get<LotTraceEvent[]>(namespace, storageKey(tenantId, lotCode), nowMs) ?? []
      for (let i = 0; i < list.length; i++) {
        const item = list[i]
        const { eventHash, ...rest } = item
        if (computeLotEventHash(rest) !== eventHash)
          return { valid: false, steps: list.length, brokenAtStep: item.step, tipHash: null }
        const expectedPrev = i === 0 ? 'GENESIS' : list[i - 1].eventHash
        if (item.previousHash !== expectedPrev)
          return { valid: false, steps: list.length, brokenAtStep: item.step, tipHash: null }
      }
      return {
        valid: true,
        steps: list.length,
        tipHash: list.length > 0 ? list[list.length - 1].eventHash : null,
      }
    },

    listLots(tenantId: string | number, nowMs = Date.now()): Array<{ lotCode: string, steps: number, latestStage: string, tipHash: string }> {
      const prefix = `${String(tenantId)}::`
      return kv.list<LotTraceEvent[]>(namespace, nowMs)
        .filter(item => item.key.startsWith(prefix) && item.value.length > 0)
        .map((item) => {
          const last = item.value[item.value.length - 1]
          return {
            lotCode: last.lotCode,
            steps: item.value.length,
            latestStage: last.stage,
            tipHash: last.eventHash,
          }
        })
    },
  }
}

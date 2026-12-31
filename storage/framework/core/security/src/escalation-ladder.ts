import { canonicalSecurityJson, sha256Hex } from './hash-chain'

/**
 * Deterministic multi-path alert escalation ladder with acknowledgement
 * deadlines and cryptographic ACK receipts.
 *
 * Designed for life-safety, property security, barn ventilation/cold-chain,
 * and on-call paging where a single missed push notification is unacceptable.
 */

export type EscalationChannel
  = | 'critical_push'
    | 'sms'
    | 'voice_call'
    | 'backup_contact'
    | 'lorawan_relay'
    | 'control_room'
    | 'webhook'
    | (string & {})

export interface EscalationStep {
  id: string
  channel: EscalationChannel
  /** Seconds after incident creation when this rung fires if still unacknowledged. */
  delaySeconds: number
  target: string
  bypassQuietHours?: boolean
}

export interface EscalationPlan {
  incidentId: string
  createdAt: string
  steps: EscalationStep[]
}

export interface EscalationDispatchRecord {
  stepId: string
  channel: EscalationChannel
  target: string
  dispatchedAt: string
}

export interface EscalationAckReceipt {
  incidentId: string
  actorId: string
  channel: EscalationChannel
  acknowledgedAt: string
  receiptSha256: string
}

export interface EscalationState {
  incidentId: string
  dispatched: EscalationDispatchRecord[]
  acknowledged: EscalationAckReceipt | null
}

export function createEscalationPlan(
  incidentId: string,
  steps: readonly EscalationStep[],
  now: Date = new Date(),
): EscalationPlan {
  const sorted = [...steps]
    .map(step => ({
      ...step,
      delaySeconds: Math.max(0, Math.floor(step.delaySeconds)),
    }))
    .sort((a, b) => a.delaySeconds - b.delaySeconds)

  return {
    incidentId,
    createdAt: now.toISOString(),
    steps: sorted,
  }
}

export function createInitialEscalationState(incidentId: string): EscalationState {
  return {
    incidentId,
    dispatched: [],
    acknowledged: null,
  }
}

export function evaluateEscalationState(
  plan: EscalationPlan,
  state: EscalationState,
  now: Date = new Date(),
): {
  dueSteps: EscalationStep[]
  nextState: EscalationState
  completed: boolean
  nextDueAt: string | null
} {
  if (state.acknowledged) {
    return {
      dueSteps: [],
      nextState: state,
      completed: true,
      nextDueAt: null,
    }
  }

  const createdMs = new Date(plan.createdAt).getTime()
  const nowMs = now.getTime()
  const alreadySent = new Set(state.dispatched.map(item => item.stepId))

  const dueSteps: EscalationStep[] = []
  let nextDueAt: string | null = null

  for (const step of plan.steps) {
    if (alreadySent.has(step.id))
      continue

    const dueMs = createdMs + step.delaySeconds * 1000

    if (nowMs >= dueMs) {
      dueSteps.push(step)
    }
    else if (nextDueAt === null) {
      nextDueAt = new Date(dueMs).toISOString()
    }
  }

  const dispatched: EscalationDispatchRecord[] = [
    ...state.dispatched,
    ...dueSteps.map(step => ({
      stepId: step.id,
      channel: step.channel,
      target: step.target,
      dispatchedAt: now.toISOString(),
    })),
  ]

  const allSent = dispatched.length >= plan.steps.length

  return {
    dueSteps,
    nextState: {
      incidentId: state.incidentId,
      dispatched,
      acknowledged: null,
    },
    completed: allSent,
    nextDueAt,
  }
}

export function acknowledgeEscalation(
  state: EscalationState,
  ack: { actorId: string, channel: EscalationChannel, now?: Date },
): EscalationState {
  if (state.acknowledged)
    return state

  const acknowledgedAt = (ack.now ?? new Date()).toISOString()
  const receiptSha256 = sha256Hex(canonicalSecurityJson({
    incidentId: state.incidentId,
    actorId: ack.actorId,
    channel: ack.channel,
    acknowledgedAt,
    dispatchedCount: state.dispatched.length,
  }))

  return {
    ...state,
    acknowledged: {
      incidentId: state.incidentId,
      actorId: ack.actorId,
      channel: ack.channel,
      acknowledgedAt,
      receiptSha256,
    },
  }
}

import type { StacksEvents, TeamEvents } from '@stacksjs/events'
import type { RequestInstance } from '@stacksjs/types'
import { authenticatedUser } from '@stacksjs/auth/middleware'
import { enqueueAfterCommit } from '@stacksjs/database/runtime'
import { dispatch } from '@stacksjs/events'

export type TeamEventName = keyof TeamEvents

/**
 * Dispatch a team membership event after the surrounding database transaction
 * commits (and not at all if the transaction rolls back), mirroring
 * `announceSecurityEvent` (stacksjs/stacks#3730). Outside a transaction the
 * event is dispatched immediately.
 */
export function announceTeamEvent<K extends TeamEventName>(event: K, payload: StacksEvents[K]): void {
  const send = (): void => {
    dispatch(event, payload)
  }
  if (!enqueueAfterCommit(send))
    send()
}

/** Resolve the numeric id of the signed-in actor triggering a team action, or null. */
export async function resolveTeamEventActorId(request: RequestInstance): Promise<number | null> {
  let raw: unknown
  try {
    const actor = await authenticatedUser(request as any)
    raw = actor?.id
  }
  catch {
    raw = undefined
  }
  if (raw === undefined || raw === null)
    raw = (request as any)?._authenticatedUser?.id
  if (raw === undefined || raw === null)
    return null
  const id = Number(raw)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

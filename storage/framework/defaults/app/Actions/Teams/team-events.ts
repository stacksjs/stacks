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
 * event is dispatched immediately. A listener that throws is logged without
 * altering the action's answer because the membership has already committed.
 */
export function announceTeamEvent<K extends TeamEventName>(event: K, payload: StacksEvents[K]): void {
  const send = (): void => {
    try {
      const sent = dispatch(event, payload) as unknown
      if (sent instanceof Promise)
        sent.catch(error => console.warn(`[teams] A ${event} listener failed:`, error))
    }
    catch (error) {
      console.warn(`[teams] A ${event} listener failed:`, error)
    }
  }
  if (!enqueueAfterCommit(send))
    send()
}

/** Resolve the numeric id of the signed-in actor triggering a team action, or null. */
export async function resolveTeamEventActorId(request: RequestInstance<object>): Promise<number | null> {
  let raw: unknown

  try {
    const actor = await authenticatedUser(request as unknown as Parameters<typeof authenticatedUser>[0])
    raw = actor?.id
  }
  catch {
    raw = undefined
  }

  if (raw === undefined || raw === null)
    raw = (request as { _authenticatedUser?: { id?: unknown } } | null | undefined)?._authenticatedUser?.id
  if (raw === undefined || raw === null)
    return null

  const id = Number(raw)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

/** Alias for `resolveTeamEventActorId` (stacksjs/stacks#3730). */
export function teamActorId(request: RequestInstance): Promise<number | null> {
  return resolveTeamEventActorId(request)
}

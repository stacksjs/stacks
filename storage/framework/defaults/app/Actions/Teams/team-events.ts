import type { TeamEvents } from '@stacksjs/events'
import type { RequestInstance } from '@stacksjs/types'
import { authenticatedUser } from '@stacksjs/auth/middleware'
import { enqueueAfterCommit } from '@stacksjs/database/runtime'
import { dispatch } from '@stacksjs/events'

/**
 * Dispatch a team membership event once the change has committed: at once
 * when no transaction is open (the actions call this after theirs), after the
 * outer one commits when one is, and never when it rolls back. A listener
 * that throws is the listener's problem, not the change's: the membership
 * has already changed, so the failure is logged and the action answers as it
 * would have.
 */
export function announceTeamEvent<K extends keyof TeamEvents>(event: K, payload: TeamEvents[K]): void {
  const send = (): void => {
    try {
      const sent = dispatch(event, payload as never) as unknown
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

/** The signed-in user making a request, as the team actions find it, or null: who changed a membership. */
export async function teamActorId(request: RequestInstance): Promise<number | null> {
  try {
    const user = await authenticatedUser(request)
    const id = Number(user?.id)
    return Number.isInteger(id) && id > 0 ? id : null
  }
  catch {
    return null
  }
}

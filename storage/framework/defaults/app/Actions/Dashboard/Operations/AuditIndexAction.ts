import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { operationsControlPlane } from './control-plane'

export default new Action({
  name: 'AuditIndexAction',
  description: 'Returns the append-only operator event stream and its correlated operations.',
  method: 'GET',
  apiResponse: true,
  async handle(_request: RequestInstance) {
    const controlPlane = operationsControlPlane()
    const events = controlPlane.store.listEvents({ projectId: controlPlane.project.id, limit: 500 })
    const operations = controlPlane.store.listOperations({ projectId: controlPlane.project.id, limit: 200 })
    const actorNames = new Map<string, string>()
    const resolveActorName = (actorId: string | null | undefined): string => {
      if (!actorId)
        return 'System'
      const cached = actorNames.get(actorId)
      if (cached !== undefined)
        return cached
      const name = controlPlane.store.getActor(actorId)?.displayName || 'Unknown operator'
      actorNames.set(actorId, name)
      return name
    }
    return {
      events: events.map(event => ({ ...event, actorName: resolveActorName(event.actorId) })),
      operations,
      summary: {
        events: events.length,
        operators: new Set(events.map(event => event.actorId).filter(Boolean)).size,
        failures: events.filter(event => event.level === 'error').length,
        latestSequence: events.reduce((latest, event) => Math.max(latest, event.sequence), 0),
      },
    }
  },
})

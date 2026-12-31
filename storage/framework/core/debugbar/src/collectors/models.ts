import type { Collector, CollectorContext } from '../collectors'
import type { ModelCountEntry, ModelsSection } from '../types'

export interface ModelHydrateEvent {
  model: string
  table?: string
}

const SLOT = 'models:counts'

/** The ORM hydration hook handed to `@stacksjs/query-builder`. Separate so tests can drive it directly. */
export function createModelHydrationHook({ current }: Pick<CollectorContext, 'current'>): (event: ModelHydrateEvent) => void {
  return (event: ModelHydrateEvent): void => {
    const collection = current()
    if (!collection || typeof event?.model !== 'string' || !event.model)
      return

    let counts = collection.get<Map<string, ModelCountEntry>>(SLOT)

    if (!counts) {
      counts = new Map()
      collection.set(SLOT, counts)
    }

    const existing = counts.get(event.model)

    if (existing) {
      existing.count++
      if (!existing.table && event.table)
        existing.table = event.table
    }
    else {
      counts.set(event.model, {
        model: event.model,
        ...(event.table ? { table: event.table } : {}),
        count: 1,
      })
    }
  }
}

export const modelsCollector: Collector = {
  name: 'models',
  label: 'Models',
  async install(context) {
    const { registerPersistentQueryHooks } = await import('@stacksjs/query-builder')
    const onModelHydrate = createModelHydrationHook(context)
    return registerPersistentQueryHooks({ onModelHydrate })
  },
  collect(collection): ModelsSection | undefined {
    const counts = collection.get<Map<string, ModelCountEntry>>(SLOT)
    if (!counts || counts.size === 0)
      return undefined

    const models = [...counts.values()].sort((a, b) => b.count - a.count || a.model.localeCompare(b.model))
    const total = models.reduce((sum, entry) => sum + entry.count, 0)
    return { total, models }
  },
}

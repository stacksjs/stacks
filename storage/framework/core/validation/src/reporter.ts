import { AsyncLocalStorage } from 'node:async_hooks'

export interface MessageObject { message: string, value: string, field: string }
interface ValidationReport {
  scoped: boolean
  bags: Record<string, MessageObject[]>
}

const key = Symbol.for('stacks.validation.reportStorage')
const reports = ((globalThis as Record<symbol, unknown>)[key] ??= new AsyncLocalStorage<ValidationReport>()) as AsyncLocalStorage<ValidationReport>

function ensureStore(): ValidationReport {
  let store = reports.getStore()

  if (!store) {
    store = { scoped: false, bags: Object.create(null) }
    reports.enterWith(store)
  }

  return store
}

/** Called synchronously before a validation operation's first await. */
export function beginValidation(bagName = 'default'): void {
  const existing = reports.getStore()

  if (existing?.scoped) {
    existing.bags[bagName] = []
    return
  }

  if (bagName === 'default') {
    reports.enterWith({ scoped: false, bags: Object.assign(Object.create(null), { default: [] }) })
    return
  }

  if (existing) {
    existing.bags[bagName] = []
    return
  }

  reports.enterWith({ scoped: false, bags: Object.assign(Object.create(null), { [bagName]: [] }) })
}

/** Explicit scope for standalone tasks or adapters that report errors themselves. */
export function withValidationContext<T>(run: () => T): T {
  return reports.run({ scoped: true, bags: Object.assign(Object.create(null), { default: [] }) }, run)
}

export function reportError(errors: MessageObject[], bagName = 'default'): void {
  const store = ensureStore()
  store.bags[bagName] = errors.map(error => ({ ...error }))
}

export function getErrors(bagName = 'default'): MessageObject[] {
  const bag = reports.getStore()?.bags[bagName]
  return bag ? bag.map(error => ({ ...error })) : []
}

export function getErrorBags(): Record<string, MessageObject[]> {
  const bags = reports.getStore()?.bags
  if (!bags)
    return {}

  const out: Record<string, MessageObject[]> = {}
  for (const [name, messages] of Object.entries(bags))
    out[name] = messages.map(error => ({ ...error }))
  return out
}

export function hasErrors(bagName = 'default'): boolean {
  return (reports.getStore()?.bags[bagName]?.length ?? 0) > 0
}

export function clearErrors(bagName?: string): void {
  const store = reports.getStore()
  if (!store)
    return

  if (bagName === undefined) {
    store.bags = Object.create(null)
  }
  else {
    delete store.bags[bagName]
  }
}

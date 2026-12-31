export interface ChaosFaultConfig {
  enabled: boolean
  injectLatencyMs?: number
  failWithStatus?: number
  failRate?: number // 0..1
  deterministicCounter?: boolean
}

export interface ChaosFaultInjector {
  execute: <T>(operationName: string, fn: () => Promise<T>) => Promise<T>
  injectedFaultCount: () => number
}

export class InjectedChaosError extends Error {
  readonly status: number

  constructor(operationName: string, status: number) {
    super(`Chaos fault injected on ${operationName} (HTTP ${status})`)
    this.name = 'InjectedChaosError'
    this.status = status
  }
}

export function createChaosFaultInjector(config: ChaosFaultConfig): ChaosFaultInjector {
  let calls = 0
  let faults = 0

  async function execute<T>(operationName: string, fn: () => Promise<T>): Promise<T> {
    if (!config.enabled) {
      return fn()
    }

    calls += 1

    if (config.injectLatencyMs && config.injectLatencyMs > 0) {
      await new Promise(resolve => setTimeout(resolve, config.injectLatencyMs))
    }

    const rate = Math.max(0, Math.min(1, config.failRate ?? 0))
    const shouldFail = rate >= 1 || (rate > 0 && (config.deterministicCounter ? (calls % Math.max(1, Math.round(1 / rate)) === 0) : Math.random() < rate))

    if (shouldFail) {
      faults += 1
      throw new InjectedChaosError(operationName, config.failWithStatus ?? 503)
    }

    return fn()
  }

  function injectedFaultCount(): number {
    return faults
  }

  return { execute, injectedFaultCount }
}

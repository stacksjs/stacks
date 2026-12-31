import { config } from '@stacksjs/config'

/**
 * The meters a `UsageEvent` may record (stacksjs/stacks#3581). Config only, so
 * a model can import it.
 *
 * `config.saas.meters`, when set, is the whole list. Otherwise it is the
 * framework's five messaging meters plus every meter a plan in
 * `config/saas.ts` sets a limit for, so declaring `limits: { requests: 1000 }`
 * on a plan is enough to record `requests` usage, and apps that record the
 * five original meters keep working.
 */

export const DEFAULT_USAGE_METERS: readonly string[] = ['contacts', 'email_sends', 'sms_segments', 'ai_generations', 'storage_bytes']

interface UsageMeterConfig {
  meters?: readonly string[]
  plans?: ReadonlyArray<{ limits?: Record<string, unknown> | null }>
}

/** The meter names the app records usage under, in declaration order. */
export function usageMeters(): string[] {
  const saas = (config as { saas?: UsageMeterConfig }).saas
  if (Array.isArray(saas?.meters) && saas.meters.length > 0)
    return [...new Set(saas.meters.filter(meter => typeof meter === 'string' && meter.length > 0))]

  const meters = new Set(DEFAULT_USAGE_METERS)

  for (const plan of saas?.plans ?? []) {
    for (const meter of Object.keys(plan?.limits ?? {}))
      meters.add(meter)
  }

  return [...meters]
}

/** Whether `meter` is one the app declares. */
export function isUsageMeter(meter: unknown): meter is string {
  return typeof meter === 'string' && usageMeters().includes(meter)
}

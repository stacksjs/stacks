/**
 * stacksjs/stacks#3581: the meters a UsageEvent may record come from config,
 * not a hard-coded list of five messaging meters.
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { config, overridesReady } from '@stacksjs/config'
import { DEFAULT_USAGE_METERS, isUsageMeter, usageMeters } from '../src/usage-meters'

// The app's config replaces whole sections once it has loaded.
await overridesReady

const saas = config.saas as unknown as { meters?: string[], plans: Array<{ limits?: Record<string, number | null> }> }
const originalPlans = saas.plans
const UsageEvent = (await import('../../../defaults/app/Models/UsageEvent')).default as unknown as {
  attributes: { meter: { validation: { rule: { validate: (value: unknown) => { valid: boolean, errors?: Array<{ message: string }> } } } } }
}
const meterRule = UsageEvent.attributes.meter.validation.rule

afterEach(() => {
  delete saas.meters
  saas.plans = originalPlans
})

describe('usageMeters()', () => {
  test('the five original meters stay valid, plus every meter a plan limits', () => {
    saas.plans = [{ limits: { requests: 1000, seats: 1 } }, { limits: { requests: null, tiles: 50 } }]
    expect(usageMeters()).toEqual([...DEFAULT_USAGE_METERS, 'requests', 'seats', 'tiles'])
  })

  test('config.saas.meters is the whole list when set', () => {
    saas.meters = ['requests', 'sessions']
    expect(usageMeters()).toEqual(['requests', 'sessions'])
    expect(isUsageMeter('email_sends')).toBe(false)
  })
})

describe('UsageEvent.meter', () => {
  test('accepts a meter the app declares, without editing the model', () => {
    saas.plans = [{ limits: { tiles: 50 } }]
    expect(meterRule.validate('tiles').valid).toBe(true)
    expect(meterRule.validate('email_sends').valid).toBe(true)
  })

  test('rejects an undeclared meter, naming the valid ones', () => {
    saas.meters = ['requests', 'sessions']
    const result = meterRule.validate('tiles')
    expect(result.valid).toBe(false)
    expect(result.errors).toEqual([{ message: 'Must be one of: requests, sessions' }])
  })
})

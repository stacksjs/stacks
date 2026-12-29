import type { StoredFeature } from '../src/assignment'
import { expiryTime } from '../src/assignment'
import { createFeatureFlags } from '../src/manager'
import { percentage, variants } from '../src/strategies'

declare module '../src/index' {
  interface FeatureFlagRegistry {
    'checkout-variant': 'control' | 'express'
    'beta-dashboard': boolean
  }
}

type Assert<T extends true> = T
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false

export async function typedFeatureFlags(): Promise<void> {
  const flags = createFeatureFlags()

  // when() / unless() pass narrowed FeatureValueFor<N> and drop undefined when both branches provided
  const chosen = await flags.when(
    'checkout-variant',
    variant => variant === 'express' ? 'fast' : 'std',
    () => 'off',
  )
  // eslint-disable-next-line pickier/no-unused-vars
  type ChosenIsString = Assert<Equal<typeof chosen, string>>

  const maybeChosen = await flags.when(
    'checkout-variant',
    (variant) => {
      // @ts-expect-error variant is `'control' | 'express'`, not `'legacy'`
      void (variant === 'legacy')
      return variant
    },
  )
  // eslint-disable-next-line pickier/no-unused-vars
  type MaybeChosenType = Assert<Equal<typeof maybeChosen, 'control' | 'express' | undefined>>

  const scoped = flags.for({ id: 1 })
  const scopedResult = await scoped.unless(
    'beta-dashboard',
    () => 0,
    enabled => enabled ? 1 : 2,
  )
  // eslint-disable-next-line pickier/no-unused-vars
  type ScopedResultIsNumber = Assert<Equal<typeof scopedResult, number>>

  // forceOn / rollout / getOverride narrow value against FeatureFlagRegistry
  flags.forceOn('checkout-variant', 'express')
  await flags.rollout('checkout-variant', 25, { value: 'express' })
  const overrideVal = flags.getOverride('checkout-variant')
  // eslint-disable-next-line pickier/no-unused-vars
  type OverrideType = Assert<Equal<typeof overrideVal, 'control' | 'express' | undefined>>

  // @ts-expect-error `'invalid'` is not assignable to `'control' | 'express'`
  flags.forceOn('checkout-variant', 'invalid')
  // @ts-expect-error `'invalid'` is not assignable to `'control' | 'express'`
  await flags.rollout('checkout-variant', 50, { value: 'invalid' })

  // define / assignment / assignments / rolloutOf / all narrow against FeatureFlagRegistry
  flags.define('checkout-variant', 'control')
  flags.define('checkout-variant', () => 'express')
  flags.define({ 'checkout-variant': 'express', 'beta-dashboard': true })
  // @ts-expect-error `'legacy'` is not a valid checkout-variant value
  flags.define('checkout-variant', 'legacy')
  // @ts-expect-error resolver return type checked against FeatureFlagRegistry
  flags.define('checkout-variant', () => 'legacy')

  const oneAssign = await flags.assignment('checkout-variant')
  const scopedAssign = await scoped.assignment('checkout-variant')
  const manyAssigns = await flags.assignments('beta-dashboard')
  const activeRollout = await flags.rolloutOf('checkout-variant')
  const allFlags = await flags.all()

  // eslint-disable-next-line pickier/no-unused-vars
  type OneAssignVal = Assert<Equal<NonNullable<typeof oneAssign>['value'], 'control' | 'express'>>
  // eslint-disable-next-line pickier/no-unused-vars
  type ScopedAssignVal = Assert<Equal<NonNullable<typeof scopedAssign>['value'], 'control' | 'express'>>
  // eslint-disable-next-line pickier/no-unused-vars
  type ManyAssignVal = Assert<Equal<typeof manyAssigns[number]['value'], boolean>>
  // eslint-disable-next-line pickier/no-unused-vars
  type RolloutVal = Assert<Equal<NonNullable<typeof activeRollout>['value'], 'control' | 'express'>>
  // eslint-disable-next-line pickier/no-unused-vars
  type AllCheckoutVal = Assert<Equal<typeof allFlags['checkout-variant'], 'control' | 'express' | undefined>>

  // percentage() returns boolean resolver, variants() preserves exact literal union
  flags.define('beta-dashboard', percentage(50))
  flags.define('checkout-variant', variants({ control: 50, express: 50 } as const))
  // @ts-expect-error `'legacy'` is not assignable to `'control' | 'express'`
  flags.define('checkout-variant', variants({ control: 50, legacy: 50 }))

  const expNull = expiryTime(null, Date.now())
  const expNum = expiryTime(new Date(Date.now() + 1000), Date.now())
  // eslint-disable-next-line pickier/no-unused-vars
  type ExpNullCheck = Assert<Equal<typeof expNull, null>>
  // eslint-disable-next-line pickier/no-unused-vars
  type ExpNumCheck = Assert<Equal<typeof expNum, number>>

  // StoredFeature discriminates on assigned
  const checkStored = (stored: StoredFeature): void => {
    if (!stored.assigned) {
      const noExp: null = stored.expiresAt
      const noPct: undefined = stored.percentage
      void [noExp, noPct]
    }
  }

  void [chosen, maybeChosen, scopedResult, overrideVal, oneAssign, scopedAssign, manyAssigns, activeRollout, allFlags, expNull, expNum, checkStored]
}

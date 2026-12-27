import { createFeatureFlags } from '../src/manager'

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

  void [chosen, maybeChosen, scopedResult, overrideVal]
}

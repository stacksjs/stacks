/**
 * An app types its own config namespace by augmenting `ConfigNamespaces`
 * (stacksjs/stacks#3582), exactly as the docs and the stacks-config skill
 * show. `config/fleet.ts` loads as `config.fleet`; this is what makes
 * `config.fleet.engine` typed in the app.
 *
 * Compiled with `src/defaults.ts` in the program on purpose: augmenting
 * `StacksOptions` instead made the framework's defaults (typed as a complete
 * `StacksOptions`) fail to typecheck for any app compiling it from source.
 */
import type { ConfigValidator } from '@stacksjs/types'
import { awaitConfig, config, getConfig } from '../src/index'
import { defaults } from '../src/defaults'

interface FleetConfig {
  engine: 'typesense' | 'meilisearch'
  tiles?: { maxZoom: number }
}

declare module '@stacksjs/types' {
  interface ConfigNamespaces {
    fleet: FleetConfig
  }
}

type Expect<T extends true> = T
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false

export type EngineIsTyped = Expect<Equal<typeof config.fleet.engine, 'typesense' | 'meilisearch'>>
export type NestedKeysAreTyped = Expect<Equal<typeof config.fleet.tiles, { maxZoom: number } | undefined>>
export type GetConfigFollows = Expect<Equal<ReturnType<typeof getConfig>['fleet'], FleetConfig>>
export type AwaitConfigFollows = Expect<Equal<Awaited<ReturnType<typeof awaitConfig>>['fleet'], FleetConfig>>
// The framework defaults do not grow an app key.
export type DefaultsUntouched = Expect<Equal<'fleet' extends keyof typeof defaults ? true : false, false>>

// @ts-expect-error Not one of the declared engines.
export const wrongEngine: FleetConfig['engine'] = 'elastic'

// The framework's own sections are untouched by the augmentation.
export type FrameworkSectionsIntact = Expect<Equal<typeof config.app.name, string | undefined>>

export const validate: ConfigValidator<FleetConfig> = fleet => fleet.engine === 'typesense'
  ? undefined
  : [{ path: 'engine', message: 'only typesense is supported here' }]

// @ts-expect-error A validator reports messages or issues, not numbers.
export const badValidate: ConfigValidator<FleetConfig> = () => 42

// Dot-path inference over `LoadedConfig` (including augmented `ConfigNamespaces`).
const appName = config.get('app.name')
export type DotPathAppName = Expect<Equal<typeof appName, string | undefined>>
const appNameWithDefault = config.get('app.name', 'Stacks')
export type DotPathAppNameDefault = Expect<Equal<typeof appNameWithDefault, string>>
const fleetEngine = config.get('fleet.engine')
export type DotPathFleetEngine = Expect<Equal<typeof fleetEngine, 'typesense' | 'meilisearch'>>

export function typedConfigSet(): void {
  config.set('app.name', 'Stacks')
  config.set('fleet.engine', 'meilisearch')
  // @ts-expect-error `app.name` expects `string | undefined`, not a number
  config.set('app.name', 123)
  // @ts-expect-error `fleet.engine` rejects undeclared engines
  config.set('fleet.engine', 'elastic')
}

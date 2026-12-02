/**
 * An app types its own config namespace by augmenting `ConfigNamespaces`
 * (stacksjs/stacks#3582), exactly as the docs and the stacks-config skill
 * show. `config/maps.ts` loads as `config.maps`; this is what makes
 * `config.maps.engine` typed in the app.
 *
 * Compiled with `src/defaults.ts` in the program on purpose: augmenting
 * `StacksOptions` instead made the framework's defaults (typed as a complete
 * `StacksOptions`) fail to typecheck for any app compiling it from source.
 */
import type { ConfigValidator } from '@stacksjs/types'
import { awaitConfig, config, getConfig } from '../src/index'
import { defaults } from '../src/defaults'

interface MapsConfig {
  engine: 'typesense' | 'meilisearch'
  tiles?: { maxZoom: number }
}

declare module '@stacksjs/types' {
  interface ConfigNamespaces {
    maps: MapsConfig
  }
}

type Expect<T extends true> = T
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false

export type EngineIsTyped = Expect<Equal<typeof config.maps.engine, 'typesense' | 'meilisearch'>>
export type NestedKeysAreTyped = Expect<Equal<typeof config.maps.tiles, { maxZoom: number } | undefined>>
export type GetConfigFollows = Expect<Equal<ReturnType<typeof getConfig>['maps'], MapsConfig>>
export type AwaitConfigFollows = Expect<Equal<Awaited<ReturnType<typeof awaitConfig>>['maps'], MapsConfig>>
// The framework defaults do not grow an app key.
export type DefaultsUntouched = Expect<Equal<'maps' extends keyof typeof defaults ? true : false, false>>

// @ts-expect-error Not one of the declared engines.
export const wrongEngine: MapsConfig['engine'] = 'elastic'

// The framework's own sections are untouched by the augmentation.
export type FrameworkSectionsIntact = Expect<Equal<typeof config.app.name, string | undefined>>

export const validate: ConfigValidator<MapsConfig> = maps => maps.engine === 'typesense'
  ? undefined
  : [{ path: 'engine', message: 'only typesense is supported here' }]

// @ts-expect-error A validator reports messages or issues, not numbers.
export const badValidate: ConfigValidator<MapsConfig> = () => 42

import type { IosMobileConfig } from '@stacksjs/types'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** What stx's native compiler answers (`@stacksjs/stx/native`). */
interface NativeBundleResult {
  outFile?: string
  /** The bundle's code; with no `outFile`, nothing was written. */
  code?: string
  /** Each route's own file, when `routesDir` was given (stx 0.2.571 and later). */
  routes?: Record<string, string>
  diagnostics?: Array<{ level?: string, message: string, file?: string }>
}

type CompileNativeBundle = (options: {
  screens: Record<string, string>
  initialScreen?: string
  minify?: boolean
  outFile?: string
  /** One bundle per route, in this directory, instead of one for all. */
  routesDir?: string
  root?: string
  /** The app script, run once beside the screens (stx 0.2.504 and later). */
  app?: string
  /** The runtime as a file of its own beside the route files (stx 0.2.578 and later). */
  sharedRuntime?: boolean
  /** Messages a language at a time, beside the route files (stx 0.2.578 and later). */
  messages?: { dir: string, languages: string[] }
  /** Web-storage keys shared with the Keychain: a web view's sign-in is the native screens' (stx 0.2.661 and later). */
  shareStorage?: Record<string, string>
}) => Promise<NativeBundleResult>

/** Old native hosts must not silently broaden a configured route. */
export function assertCraftSupportsRouteConstraints(constraints: IosMobileConfig['nativeScreenConstraints'], supported?: boolean, platform: 'ios' | 'android' = 'ios'): void {
  if (constraints !== undefined && supported !== true)
    throw new Error(`${platform}.nativeScreenConstraints requires a Craft builder with nativeRouteConstraints support. Install the current published craft-native package.`)
}

/**
 * The screen name a `nativeScreens` value stands for. A value is either a
 * screen's name in `nativeScreensDir` (`Today`) or, so the web views can be the
 * app's screens too, a view's path from the project root
 * (`resources/views/calendar.stx`), named after it (`views-calendar`): one
 * source for the web page and the native screen.
 */
export function nativeScreenName(value: string): string {
  if (!value.endsWith('.stx')) return value
  return value.replace(/\.stx$/, '').replace(/^resources\//, '').replace(/^\.?\//, '').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '')
}

/** `nativeScreens` as Craft reads it: each path to the name of the screen it opens. */
export function nativeScreenRoutes(config: Pick<IosMobileConfig, 'nativeScreens'>): Record<string, string> | undefined {
  if (!config.nativeScreens) return undefined
  return Object.fromEntries(Object.entries(config.nativeScreens).map(([path, value]) => [path, nativeScreenName(value)]))
}

/**
 * The `.stx` file each native screen is drawn from: one per screen name in
 * `nativeScreens`, in `nativeScreensDir` (`resources/native` by default), or
 * the view a path names (`resources/views/calendar.stx`). A screen named
 * twice, for two paths, is compiled once.
 */
export function nativeScreenFiles(config: Pick<IosMobileConfig, 'nativeScreens' | 'nativeScreensDir'>, root: string, section: 'ios' | 'android' = 'ios'): Record<string, string> {
  const dir = resolve(root, config.nativeScreensDir ?? 'resources/native')
  const files: Record<string, string> = {}
  for (const value of Object.values(config.nativeScreens ?? {})) {
    const name = nativeScreenName(value)
    if (files[name]) continue
    const file = value.endsWith('.stx') ? resolve(root, value) : join(dir, `${value}.stx`)
    if (!existsSync(file))
      throw new Error(`${section}.nativeScreens names the screen "${value}", but ${file} does not exist.`)
    files[name] = file
  }
  return files
}

/** The app script's file (`nativeApp`), or null when the app has none. */
export function nativeAppFile(config: Pick<IosMobileConfig, 'nativeApp'>, root: string, section: 'ios' | 'android' = 'ios'): string | null {
  if (!config.nativeApp) return null
  const file = resolve(root, config.nativeApp)
  if (!existsSync(file))
    throw new Error(`${section}.nativeApp names ${config.nativeApp}, but ${file} does not exist.`)
  return file
}

/**
 * Compiles the app's native screens into what Craft runs them from, and
 * answers its path; nothing when the app has none. It goes in the generated
 * project's own folder, so a rebuild replaces it and git never sees it.
 *
 * With `routes` (a Craft that runs each screen from its own file, its
 * builder's `nativeRouteBundles`), that is a directory of one bundle per
 * route. Every screen is a JavaScriptCore context that evaluates the whole
 * file it is given, so one file of every screen made each tab, push and the
 * app script parse all of them first: ~170 ms of main thread per screen for
 * HQ's 17 MB. Otherwise, the one-file bundle.
 */
export async function compileNativeScreens(
  config: Pick<IosMobileConfig, 'nativeScreens' | 'nativeScreensDir' | 'nativeApp' | 'nativeMessages' | 'shareStorage'>,
  root: string,
  output: string,
  compile?: CompileNativeBundle,
  /** Which section of config/mobile.ts the screens came from, for the errors. */
  section: 'ios' | 'android' = 'ios',
  /**
   * What the Craft builder does with route files: install them (`routes`),
   * evaluate stx's shared runtime before each (`runtime`, its
   * `nativeRouteRuntime`), give screens their messages a language at a time
   * (`messages`, its `nativeMessages`), and optional `signal` for cancellation.
   */
  options: { routes?: boolean, runtime?: boolean, messages?: boolean, signal?: AbortSignal } = {},
): Promise<{ outFile: string, diagnostics: NativeBundleResult['diagnostics'] } | null> {
  if (options.signal?.aborted) {
    const error = new Error(`Native screen compilation for ${section} cancelled before start`)
    error.name = 'AbortError'
    throw error
  }
  const screens = nativeScreenFiles(config, root, section)
  const names = Object.keys(screens)
  const app = nativeAppFile(config, root, section)
  if (!names.length) {
    if (app) throw new Error(`${section}.nativeApp runs beside native screens: list them in ${section}.nativeScreens`)
    return null
  }

  const compileBundle = compile ?? (await import('@stacksjs/stx/native') as { compileNativeBundle: CompileNativeBundle }).compileNativeBundle
  // The keys the page shares with the Keychain are the web views' too: a
  // sign-in in a view compiled as a native screen is the app's session.
  const share = config.shareStorage && Object.keys(config.shareStorage).length ? { shareStorage: { ...config.shareStorage } } : {}
  if (options.signal?.aborted) {
    const error = new Error(`Native screen compilation for ${section} cancelled`)
    error.name = 'AbortError'
    throw error
  }
  mkdirSync(output, { recursive: true })
  const outFile = join(output, 'native-screens.js')
  const routesDir = join(output, 'native-screens')
  // Whichever layout this build makes, the other one's leftovers go, so
  // Craft can never install a stale copy beside the fresh one.
  rmSync(options.routes ? outFile : routesDir, { recursive: true, force: true })
  if (options.routes) {
    rmSync(routesDir, { recursive: true, force: true })
    const sharedRuntime = options.runtime === true
    // Only for a Craft that reads them: otherwise every language stays in
    // the screens' code, as in the one-file bundle.
    const messages = sharedRuntime && options.messages && config.nativeMessages ? { dir: config.nativeMessages.dir, languages: [...config.nativeMessages.languages] } : undefined
    const result = await compileBundle({ screens, initialScreen: names[0], minify: true, routesDir, root, ...(sharedRuntime ? { sharedRuntime } : {}), ...(app ? { app } : {}), ...(messages ? { messages } : {}), ...share })
    if (options.signal?.aborted) {
      rmSync(routesDir, { recursive: true, force: true })
      const error = new Error(`Native screen compilation for ${section} cancelled after route bundle compile`)
      error.name = 'AbortError'
      throw error
    }
    if (result.routes && Object.keys(result.routes).length)
      return { outFile: routesDir, diagnostics: result.diagnostics ?? [] }
    // An stx without routesDir answered the one-file bundle's code instead.
    if (!result.code) throw new Error('stx compiled no native bundle: it wrote no route files and returned no code')
    writeFileSync(outFile, result.code)
    return { outFile, diagnostics: result.diagnostics ?? [] }
  }
  const result = await compileBundle({ screens, initialScreen: names[0], minify: true, outFile, root, ...(app ? { app } : {}), ...share })
  if (options.signal?.aborted) {
    rmSync(outFile, { force: true })
    const error = new Error(`Native screen compilation for ${section} cancelled after bundle compile`)
    error.name = 'AbortError'
    throw error
  }
  return { outFile: result.outFile || outFile, diagnostics: result.diagnostics ?? [] }
}

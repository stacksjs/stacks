import type { AndroidMobileConfig, MobileConfig } from '@stacksjs/types'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { applyWithheldEnv } from '@stacksjs/env'
import { resolveAndroidMobileConfig } from '@stacksjs/mobile'
import { projectPath, storagePath } from '@stacksjs/path'
import { craftBuilderSpecifier, craftBuilderVersion } from './craft-entry'
import { resolveCraftBuilderProvenance } from './craft-provenance'
import { androidRelease, assertCraftSupportsAndroid, assertCraftSupportsAndroidMapProvider, toCraftAndroidConfig, uploadAndroidMapping, validateAndroidMobileConfig } from './android-config'
import { writeAndroidShellSupport } from './android-shell'
import { assertCraftSupportsChromeFonts, portablePaths, resolveCrashReporting, resolveMobilePath, resolveNativeFonts, assertCraftSupportsNativeFonts } from './ios-config'
import { probeMobileProjectDefaults } from './mobile-project-defaults'
import { resolveNativeAssets, stageNativeAssets } from './native-assets'
import { ensureAndroidSdkLocalProperties } from './native-app'
import { assertCraftSupportsRouteConstraints, compileNativeScreens } from './native-screens'
import { androidIconTable, findMissingAndroidBundleSymbols, writeAndroidIconTable } from './android-icons'
import { reportMobileBuildTarget } from './mobile-target'
import { resolveMobileSplash } from './mobile-splash'

process.exitCode = 1

interface CraftAndroidBuilder {
  nativeSensorCapabilities?: readonly string[]
  nativeRouteConstraints?: boolean
  nativeMapProviders?: readonly string[]
  /** The builder installs a directory of route bundles (Craft 0.0.242 and later). */
  nativeRouteBundles?: boolean
  /** The app evaluates stx's shared runtime before a route's file (stx `sharedRuntime`). */
  nativeRouteRuntime?: boolean
  /** The app gives screens their messages a language at a time (stx `messages`). */
  nativeMessages?: boolean
  init(options: {
    name: string
    packageName: string
    output: string
    config: Record<string, unknown>
  }): Promise<void>
  build(options: {
    htmlPath?: string
    devServer?: string
    nativeBundlePath?: string
    iconsPath?: string
    output: string
    release?: boolean
    bundle?: boolean
    compile?: boolean
  }): Promise<void>
}

function craftAndroidEntry(): string {
  const explicit = process.env.CRAFT_ANDROID_SRC
  return explicit ? pathToFileURL(explicit).href : craftBuilderSpecifier('android', projectPath())
}

async function loadCraftAndroidBuilder(): Promise<CraftAndroidBuilder> {
  try {
    return await import(craftAndroidEntry()) as CraftAndroidBuilder
  }
  catch (error) {
    throw new Error(
      'Craft Android builder is unavailable. Install the current craft-native package or set CRAFT_ANDROID_SRC to packages/android/src/index.ts in a Craft checkout.',
      { cause: error },
    )
  }
}

const configPath = projectPath('config/mobile.ts')
if (!existsSync(configPath)) throw new Error('Missing config/mobile.ts. Add an android section before running `buddy build:android`.')
applyWithheldEnv()
const configModule = await import(`${pathToFileURL(configPath).href}?t=${Date.now()}`) as { default: MobileConfig }
const androidSection = configModule.default.android as AndroidMobileConfig | undefined
if (!androidSection) throw new Error('config/mobile.ts must define an android section')
// The shared `crashReporting` under Android's own; the shared gate unless
// Android declares its own, which replaces it whole.
const resolvedAndroid = resolveAndroidMobileConfig(configModule.default, { env: process.env, inferred: probeMobileProjectDefaults(projectPath()) })
const nativeAssets = resolveNativeAssets(configModule.default.nativeAssets, resolvedAndroid.nativeAssets)
const config = {
  ...resolvedAndroid,
  crashReporting: resolveCrashReporting(configModule.default.crashReporting, resolvedAndroid.crashReporting),
  nativeGate: resolvedAndroid.nativeGate ?? configModule.default.nativeGate,
  ...(nativeAssets ? { nativeAssets } : {}),
}
validateAndroidMobileConfig(config)

const output = resolveMobilePath(projectPath(), config.output) ?? storagePath('framework/mobile/android')
const webAssets = resolveMobilePath(projectPath(), config.webAssets)
const fallbackWebAssets = resolveMobilePath(projectPath(), config.fallbackWebAssets)
const builder = await loadCraftAndroidBuilder()
assertCraftSupportsRouteConstraints(config.nativeScreenConstraints, builder.nativeRouteConstraints, 'android')
const craftConfig = toCraftAndroidConfig(config, builder.nativeSensorCapabilities)
craftConfig.nativeFonts = resolveNativeFonts(config.nativeFonts, projectPath())
craftConfig.appIconPath = resolveMobilePath(projectPath(), config.appIcon)
craftConfig.notificationIconPath = resolveMobilePath(projectPath(), config.notificationIcon)
craftConfig.googleServicesFile = resolveMobilePath(projectPath(), config.googleServicesFile)
if (process.env.NODE_ENV === 'production' && config.capabilities?.pushNotifications && !craftConfig.googleServicesFile) {
  throw new Error('Production Android push notifications require android.googleServicesFile in config/mobile.ts')
}

// `buddy build:android --bundle` (STACKS_ANDROID_BUNDLE=1): an Android App
// Bundle for Google Play, always a release build.
const appBundle = process.env.STACKS_ANDROID_BUNDLE === '1'
const release = appBundle || process.env.NODE_ENV === 'production'

// Screens drawn natively, compiled by stx into the bundle Craft copies in:
// the same screens and app script as the iOS app.
const native = config.renderer === 'native'

// One bundle per route when this Craft runs each screen from its own file.
const nativeBundle = native ? await compileNativeScreens(config, projectPath(), output, undefined, 'android', { routes: builder.nativeRouteBundles === true, runtime: builder.nativeRouteRuntime === true, messages: builder.nativeMessages === true }) : null
if (nativeBundle) {
  for (const diagnostic of nativeBundle.diagnostics ?? [])
    log.warn(`${diagnostic.file ? `${diagnostic.file}: ` : ''}${diagnostic.message}`)
  log.info(`Compiled ${Object.keys(config.nativeScreens ?? {}).length} native screen path(s) into ${nativeBundle.outFile}`)
}

// Android draws the app's configured Iconify vectors in place of SF Symbols.
// Always load LUCIDE_TO_SF so custom config.nativeIcons extends default mappings
// rather than wiping them.
const { LUCIDE_TO_SF } = native
  ? await import('@stacksjs/stx/native') as { LUCIDE_TO_SF: Record<string, string> }
  : { LUCIDE_TO_SF: {} }
const iconTable = native ? androidIconTable(projectPath(), LUCIDE_TO_SF, config.nativeIcons) : null
const iconsPath = native ? writeAndroidIconTable(projectPath(), output, LUCIDE_TO_SF, config.nativeIcons) : null
if (native && !iconsPath)
  log.warn('No @iconify-json/lucide in the app: Android draws its own glyphs for the screens\' icons.')
if (native && nativeBundle?.outFile && existsSync(nativeBundle.outFile)) {
  const missingSymbols = findMissingAndroidBundleSymbols(nativeBundle.outFile, iconTable)
  if (missingSymbols.length > 0)
    log.warn(`Android native screens reference ${missingSymbols.length} symbol(s) missing from craft-icons.json: ${missingSymbols.join(', ')}. Map them in config/mobile.ts under android.nativeIcons.symbols.`)
}

// An older Craft builds without the shell, Health Connect or background
// refresh and says nothing, so the build stops here instead.
const craftVersion = craftBuilderVersion(craftAndroidEntry(), projectPath())
assertCraftSupportsNativeFonts(config.nativeFonts, craftVersion?.version)
assertCraftSupportsChromeFonts(config, craftVersion?.version)
if (craftVersion)
  assertCraftSupportsAndroid(config, craftVersion.version, craftVersion.manifest, { appBundle })
else
  log.warn(`Could not read the craft-native version behind ${craftAndroidEntry()}, so the build cannot check that it supports what config/mobile.ts asks for.`)

// Android 12's splash icon and the window logo before it, per density, light
// and dark, from the logo (default the app icon) on the app's own colours.
// The brand's tint is iOS's `tintColor`, so both phones launch alike.
const splash = await resolveMobileSplash({
  platform: 'android',
  splash: config.splash,
  appIcon: config.appIcon,
  backgroundColor: config.backgroundColor,
  backgroundColorDark: config.backgroundColorDark,
  tintColor: configModule.default.ios?.tintColor,
}, storagePath('framework/mobile/splash'), projectPath(), craftVersion?.version, log)
if (splash?.resources) craftConfig.splashResources = splash.resources

assertCraftSupportsAndroidMapProvider(config, builder.nativeMapProviders)
await builder.init({ name: config.appName, packageName: config.packageName, output, config: craftConfig })
// Stage static native assets into Android's assets directory before Gradle compiles the APK/AAB.
const stagedNativeAssets = stageNativeAssets({
  root: projectPath(),
  destination: join(output, 'app/src/main/assets'),
  assets: config.nativeAssets,
  label: 'android.nativeAssets',
  manifestFile: join(output, '.stacks-native-assets.json'),
})
if (stagedNativeAssets.length > 0)
  log.info(`Bundled ${stagedNativeAssets.length} native asset file(s) into ${join(output, 'app/src/main/assets')}`)
reportMobileBuildTarget({ renderer: config.renderer, site: craftConfig.devServerURL, nativeBundle: nativeBundle?.outFile, webAssets, fallbackWebAssets, production: release }, log)
if (process.env.STACKS_ANDROID_SKIP_GRADLE !== '1')
  ensureAndroidSdkLocalProperties(output)
await builder.build(native
  ? { output, nativeBundlePath: nativeBundle!.outFile, iconsPath: iconsPath ?? undefined, release, bundle: appBundle, compile: process.env.STACKS_ANDROID_SKIP_GRADLE !== '1' }
  : {
      output,
      htmlPath: webAssets ?? fallbackWebAssets,
      devServer: craftConfig.devServerURL as string | undefined,
      release,
      bundle: appBundle,
      compile: process.env.STACKS_ANDROID_SKIP_GRADLE !== '1',
    })
writeAndroidShellSupport(output)

// A minified release build's frames are renamed by R8: hand bughq the
// mapping, keyed by the release the app's events name.
if (release && config.crashReporting?.key && config.crashReporting.uploadSymbols !== false && process.env.STACKS_ANDROID_SKIP_GRADLE !== '1') {
  const upload = await uploadAndroidMapping(
    `${output}/app/build/outputs/mapping/release/mapping.txt`,
    config.crashReporting.host ?? 'https://bughq.org',
    androidRelease(config),
    process.env.BUGHQ_UPLOAD_TOKEN,
  )
  if (upload.ok) log.info(upload.message)
  else log.warn(upload.message)
}

const sourceRevision = Bun.spawnSync(['git', 'rev-parse', 'HEAD'], { cwd: projectPath() }).stdout.toString().trim()
const craftConfigPath = `${output}/craft.config.json`
const generatedConfig = portablePaths(JSON.parse(readFileSync(craftConfigPath, 'utf8')) as Record<string, unknown>, output, projectPath())
writeFileSync(craftConfigPath, `${JSON.stringify(generatedConfig, null, 2)}\n`)
writeFileSync(`${output}/stacks-mobile.json`, `${JSON.stringify(portablePaths({
  schemaVersion: '1.0.0',
  platform: 'android',
  sourceRevision,
  source: native ? { kind: 'native', site: craftConfig.devServerURL } : webAssets ? { kind: 'bundled', path: webAssets } : {
    kind: 'remote',
    url: craftConfig.devServerURL,
    fallback: fallbackWebAssets ? { kind: 'bundled', path: fallbackWebAssets } : undefined,
  },
  capabilities: config.capabilities ?? {},
  generatedSourcesOwnedBy: 'craft-native',
  ...(stagedNativeAssets.length > 0 ? { nativeAssets: stagedNativeAssets } : {}),
  builder: resolveCraftBuilderProvenance(process.env.CRAFT_ANDROID_SRC),
  craft: generatedConfig,
}, output, projectPath()), null, 2)}\n`)

log.success(`Built the Craft Android project in ${output}`)
await log.flush()
process.exitCode = 0

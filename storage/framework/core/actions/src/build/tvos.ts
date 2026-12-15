import type { MobileConfig, TvosMobileConfig } from '@stacksjs/types'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { log } from '@stacksjs/cli'
import { projectPath, storagePath } from '@stacksjs/path'
import { craftBuilderSpecifier } from './craft-entry'
import { resolveXcodegen } from './ios-toolchain'

process.exitCode = 1

interface CraftTvosBuilder {
  init(options: {
    name: string
    bundleId: string
    teamId?: string
    output: string
    config: Record<string, unknown>
    simulatorOnly?: boolean
    log?: (line: string) => void
  }): Promise<{ output: string; targetName: string }>
  build(options: {
    output: string
    nativeBundlePath?: string
    nativeRoutesDir?: string
    xcodegenBin?: string
    generateProject?: boolean
    compile?: 'simulator' | 'device' | false
    log?: (line: string) => void
  }): Promise<{ projectPath?: string; appPath?: string }>
}

function craftTvosEntry(): string {
  const explicit = process.env.CRAFT_TVOS_SRC
  return explicit ? pathToFileURL(explicit).href : craftBuilderSpecifier('tvos', projectPath())
}

async function loadCraftTvosBuilder(): Promise<CraftTvosBuilder> {
  try {
    return await import(craftTvosEntry()) as CraftTvosBuilder
  }
  catch (error) {
    throw new Error(
      'Craft tvOS builder is unavailable. Install @craft-native/tvos or set CRAFT_TVOS_SRC to packages/tvos/src/index.ts in a Craft checkout.',
      { cause: error },
    )
  }
}

export function validateTvosConfig(config: TvosMobileConfig | undefined): asserts config is TvosMobileConfig {
  if (!config)
    throw new Error('Missing `tvos` section in config/mobile.ts.')
  if (!config.appName?.trim())
    throw new Error('tvos.appName is required in config/mobile.ts.')
  if (!config.bundleId || !/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(config.bundleId))
    throw new Error(`tvos.bundleId must be a valid reverse-DNS identifier, got "${config.bundleId ?? ''}".`)
  if (!config.nativeScreens || Object.keys(config.nativeScreens).length === 0)
    throw new Error('tvos.nativeScreens must declare at least one STX screen.')
}

const configPath = projectPath('config/mobile.ts')
if (!existsSync(configPath))
  throw new Error('Missing config/mobile.ts. Add a `tvos` section before running `buddy build:tvos`.')

const configModule = await import(`${pathToFileURL(configPath).href}?t=${Date.now()}`) as { default: MobileConfig }
const config = configModule.default.tvos
validateTvosConfig(config)

const root = projectPath()
const output = config.output ? resolve(root, config.output) : storagePath('framework/mobile/tvos')
const screensDir = config.nativeScreensDir ? resolve(root, config.nativeScreensDir) : resolve(root, 'resources/native/tv')
const screens: Record<string, string> = {}
for (const [route, name] of Object.entries(config.nativeScreens)) {
  const file = name.endsWith('.stx') ? resolve(root, name) : join(screensDir, `${name}.stx`)
  if (!existsSync(file))
    throw new Error(`tvos.nativeScreens["${route}"] points to ${file}, which does not exist.`)
  screens[route] = file
}

const stxNativeEntry = process.env.STX_NATIVE_SRC
  ? pathToFileURL(process.env.STX_NATIVE_SRC).href
  : '@stacksjs/stx/native'
const { compileNativeBundle } = await import(stxNativeEntry) as {
  compileNativeBundle: (opts: Record<string, unknown>) => Promise<{ outFile?: string; routes?: Record<string, string>; diagnostics?: Array<{ message: string }> }>
}

const workDir = join(output, '.stx-bundle')
mkdirSync(workDir, { recursive: true })
const bundleOut = join(workDir, 'native-screen.js')
await log.info(`Compiling ${Object.keys(screens).length} STX native screen(s) for tvOS...`)
await compileNativeBundle({
  screens,
  initialScreen: config.initialScreen ?? Object.keys(screens)[0],
  minify: true,
  outFile: bundleOut,
  root,
  ...(config.nativeApp ? { app: resolve(root, config.nativeApp) } : {}),
})

const generateProject = process.env.STACKS_TVOS_SKIP_XCODEGEN !== '1'
const xcodegen = generateProject ? await resolveXcodegen(root) : undefined
const compileMode: 'simulator' | 'device' | false = process.env.STACKS_TVOS_SKIP_XCODEBUILD === '1'
  ? false
  : process.argv.includes('--device')
    ? 'device'
    : 'simulator'

const builder = await loadCraftTvosBuilder()
await builder.init({
  name: config.appName,
  bundleId: config.bundleId,
  teamId: config.teamId,
  output,
  simulatorOnly: compileMode === 'simulator',
  config: {
    ...config,
    icon: config.icon ? resolve(root, config.icon) : undefined,
  },
  log: line => void log.info(line),
})

const built = await builder.build({
  output,
  nativeBundlePath: bundleOut,
  xcodegenBin: xcodegen ?? undefined,
  generateProject,
  compile: compileMode,
  log: line => void log.info(line),
})

writeFileSync(join(output, 'stacks-tvos.json'), `${JSON.stringify({
  platform: 'tvos',
  appName: config.appName,
  bundleId: config.bundleId,
  builtAt: new Date().toISOString(),
  projectPath: built.projectPath,
  appPath: built.appPath,
  screens: Object.keys(screens),
}, null, 2)}\n`)

await log.success(`tvOS project ready at ${built.appPath ?? built.projectPath ?? output}`)
process.exitCode = 0

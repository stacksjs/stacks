import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  buildTvOsPlan,
  buildVisionOsPlan,
  createFocusNavigator,
  DEFAULT_TVOS_OVERSCAN_INSETS,
  renderTvOsInfoPlist,
  renderVisionOsInfoPlist,
  validateTvOsConfig,
  validateVisionOsConfig,
  writeApplePlatformPlanArtifacts,
} from '../src/apple-platforms'
import { assertDesktopReleaseChannel, desktopSupport } from '../src/support'

const tempDirs: string[] = []

function makeTempDir(prefix = 'stacks-apple-platforms-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

const REPO_ROOT = resolve(import.meta.dir, '../../../../..')

describe('visionOS (#874) and tvOS (#875) platform targets', () => {
  test('registers visionos/arm64 and tvos/arm64 honestly as experimental in desktopSupportMatrix', () => {
    const visionRow = desktopSupport('visionos', 'arm64')
    const tvRow = desktopSupport('tvos', 'arm64')
    expect(visionRow?.status).toBe('experimental')
    expect(tvRow?.status).toBe('experimental')
    expect(() => assertDesktopReleaseChannel('stable', 'visionos', 'arm64')).toThrow(/cannot be released as stable/)
    expect(() => assertDesktopReleaseChannel('stable', 'tvos', 'arm64')).toThrow(/cannot be released as stable/)
  })

  test('generates valid visionOS flat iPad-compat and spatial/volumetric Info.plist, entitlements, and xcodebuild plan (#874)', () => {
    const compatPlist = renderVisionOsInfoPlist({
      appName: 'Stacks Vision',
      bundleId: 'com.stacksjs.vision',
      version: '1.2.0',
      mode: 'ipad-compat',
    })
    expect(compatPlist).toContain('<integer>2</integer>')
    expect(compatPlist).toContain('<integer>7</integer>')
    expect(compatPlist).toContain('UIWindowSceneSessionRoleApplication')

    expect(validateVisionOsConfig({
      appName: 'Bad',
      bundleId: 'com.stacksjs.bad',
      version: '1.0.0',
      mode: 'ipad-compat',
      supportsVolume: true,
    })).toContain('supportsVolume and supportsImmersiveSpace require mode: "spatial"')

    const outDir = makeTempDir('stacks-vision-plan-')
    const spatialPlan = buildVisionOsPlan({
      appName: 'SpatialStudio',
      bundleId: 'com.stacksjs.spatial',
      version: '2.0.0',
      mode: 'spatial',
      sdk: 'xrsimulator',
      supportsVolume: true,
      supportsImmersiveSpace: true,
      handTrackingUsageDescription: 'Interact with spatial panels.',
    }, { outDir })

    expect(spatialPlan.sdk).toBe('xrsimulator')
    expect(spatialPlan.infoPlist).toContain('UIWindowSceneSessionRoleVolumetricApplication')
    expect(spatialPlan.infoPlist).toContain('UIImmersionStyleMixed')
    expect(spatialPlan.infoPlist).toContain('NSHandsTrackingUsageDescription')
    expect(spatialPlan.entitlements).toContain('com.apple.security.app-sandbox')

    const artifacts = writeApplePlatformPlanArtifacts(spatialPlan, outDir)
    expect(existsSync(artifacts.infoPlistPath)).toBe(true)
    expect(existsSync(artifacts.entitlementsPath)).toBe(true)
    expect(existsSync(artifacts.planPath)).toBe(true)
  })

  test('enforces tvOS WebView prohibition and generates native tvOS manifests, overscan insets, and Top Shelf config (#875)', () => {
    expect(validateTvOsConfig({
      appName: 'WebOnly',
      bundleId: 'com.stacksjs.webtv',
      version: '1.0.0',
      useWebView: true,
      nativeScreens: { main: 'resources/views/tv/home.stx' },
    }).some(e => e.includes('WKWebView'))).toBe(true)

    expect(validateTvOsConfig({
      appName: 'NoScreens',
      bundleId: 'com.stacksjs.notv',
      version: '1.0.0',
    }).some(e => e.includes('nativeScreens'))).toBe(true)

    const tvPlist = renderTvOsInfoPlist({
      appName: 'Stacks TV',
      bundleId: 'com.stacksjs.tv',
      version: '1.0.0',
      nativeScreens: { main: 'resources/views/tv/home.stx' },
      topShelf: { style: 'carousel', extensionBundleId: 'com.stacksjs.tv.topshelf' },
      layeredAppIcon: { layers: ['back.png', 'middle.png', 'front.png'] },
    })
    expect(tvPlist).toContain('<integer>3</integer>')
    expect(tvPlist).toContain(`<integer>${DEFAULT_TVOS_OVERSCAN_INSETS.right}</integer>`)
    expect(tvPlist).toContain('<string>carousel</string>')

    const plan = buildTvOsPlan({
      appName: 'Stacks TV',
      bundleId: 'com.stacksjs.tv',
      version: '1.0.0',
      sdk: 'appletvsimulator',
      nativeScreens: { main: 'resources/views/tv/home.stx' },
    })
    expect(plan.xcodebuildArgs).toContain('appletvsimulator')
    expect(plan.metadata.webkitAllowed).toBe(false)
  })

  test('10-foot directional focus engine resolves explicit neighbors, spatial geometry, and skips disabled nodes (#875)', () => {
    const changes: Array<string | null> = []
    const nav = createFocusNavigator([
      { id: 'hero', x: 0, y: 0, width: 400, height: 120 },
      { id: 'card-1', x: 0, y: 200, width: 180, height: 120 },
      { id: 'card-2', x: 220, y: 200, width: 180, height: 120, disabled: true },
      { id: 'card-3', x: 440, y: 200, width: 180, height: 120, neighbors: { up: 'hero' } },
    ], 'hero')
    const stop = nav.onChange(id => { changes.push(id) })

    expect(nav.currentId()).toBe('hero')
    expect(nav.move('down')).toBe('card-1')
    // card-2 is disabled, so moving right jumps to card-3
    expect(nav.move('right')).toBe('card-3')
    // explicit neighbor wins on moving up
    expect(nav.move('up')).toBe('hero')
    expect(nav.focus('card-2')).toBe(false)
    stop()
    expect(changes).toEqual(['card-1', 'card-3', 'hero'])
  })

  test('CLI buddy build:vr and buddy build:tv execute end-to-end with --json', () => {
    const vrOut = makeTempDir('stacks-cli-vr-')
    const tvOut = makeTempDir('stacks-cli-tv-')

    const vrRun = Bun.spawnSync(['./buddy', 'build:vr', '--mode', 'spatial', '--volume', '--simulator', '--out-dir', vrOut, '--json'], {
      cwd: REPO_ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(vrRun.exitCode, vrRun.stderr.toString()).toBe(0)
    const vrPlan = JSON.parse(vrRun.stdout.toString()) as { platform: string, sdk: string }
    expect(vrPlan.platform).toBe('visionos')
    expect(vrPlan.sdk).toBe('xrsimulator')
    expect(readFileSync(join(vrOut, 'Info.plist'), 'utf8')).toContain('UIWindowSceneSessionRoleVolumetricApplication')

    const tvRun = Bun.spawnSync(['./buddy', 'build:tv', '--simulator', '--top-shelf', 'inset', '--out-dir', tvOut, '--json'], {
      cwd: REPO_ROOT,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(tvRun.exitCode, tvRun.stderr.toString()).toBe(0)
    const tvPlan = JSON.parse(tvRun.stdout.toString()) as { platform: string, sdk: string }
    expect(tvPlan.platform).toBe('tvos')
    expect(tvPlan.sdk).toBe('appletvsimulator')
    expect(readFileSync(join(tvOut, 'Info.plist'), 'utf8')).toContain('<string>inset</string>')
  }, 30_000)
})

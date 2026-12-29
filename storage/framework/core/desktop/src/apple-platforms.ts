/**
 * Apple visionOS (#874) and tvOS (#875) Packaging, Manifests, and 10-Foot Focus Engine
 *
 * Provides deterministic Info.plist / entitlements generation, Xcode build plans,
 * platform capability enforcement (such as rejecting WebView-only tvOS builds),
 * and a 4-way directional focus-navigation engine for remote-driven tvOS UIs.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

// ============================================================================
// Shared XML / Validation Helpers
// ============================================================================

const BUNDLE_ID_RE = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/
const VERSION_RE = /^\d+\.\d+(?:\.\d+)?$/
const TEAM_ID_RE = /^[A-Z0-9]{10}$/

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function plistWrapper(body: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    body,
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

// ============================================================================
// visionOS Target (#874)
// ============================================================================

export type VisionOsWindowMode = 'ipad-compat' | 'spatial'

export interface VisionOsBuildConfig {
  readonly appName: string
  readonly bundleId: string
  readonly version: string
  readonly buildNumber?: string
  readonly mode?: VisionOsWindowMode
  readonly minimumOsVersion?: string
  readonly sdk?: 'xros' | 'xrsimulator'
  readonly teamId?: string
  readonly supportsVolume?: boolean
  readonly supportsImmersiveSpace?: boolean
  readonly handTrackingUsageDescription?: string
  readonly worldSensingUsageDescription?: string
}

export interface ApplePlatformBuildPlan {
  readonly platform: 'visionos' | 'tvos'
  readonly sdk: string
  readonly destination: string
  readonly configuration: 'Debug' | 'Release'
  readonly scheme: string
  readonly archivePath: string
  readonly xcodebuildArgs: readonly string[]
  readonly infoPlist: string
  readonly entitlements: string
  readonly metadata: Readonly<Record<string, unknown>>
}

export function validateVisionOsConfig(config: VisionOsBuildConfig): string[] {
  const errors: string[] = []
  if (!config.appName?.trim()) errors.push('appName is required')
  if (!BUNDLE_ID_RE.test(config.bundleId)) errors.push(`bundleId must be a reverse-DNS identifier (got "${config.bundleId}")`)
  if (!VERSION_RE.test(config.version)) errors.push(`version must be numeric X.Y or X.Y.Z (got "${config.version}")`)
  if (config.teamId && !TEAM_ID_RE.test(config.teamId)) errors.push('teamId must be a 10-character Apple Developer Team ID')
  const mode = config.mode ?? 'ipad-compat'
  if (mode !== 'ipad-compat' && mode !== 'spatial') errors.push(`mode must be "ipad-compat" or "spatial" (got "${String(mode)}")`)
  if (mode === 'ipad-compat' && (config.supportsVolume || config.supportsImmersiveSpace))
    errors.push('supportsVolume and supportsImmersiveSpace require mode: "spatial"')
  return errors
}

export function renderVisionOsInfoPlist(config: VisionOsBuildConfig): string {
  const errors = validateVisionOsConfig(config)
  if (errors.length) throw new Error(`Invalid visionOS configuration: ${errors.join('; ')}`)

  const mode = config.mode ?? 'ipad-compat'
  const minOs = config.minimumOsVersion ?? '2.0'
  const buildNum = config.buildNumber ?? '1'
  const families = mode === 'ipad-compat' ? [2, 7] : [7]
  const sceneRoles: string[] = [
    '      <key>UIWindowSceneSessionRoleApplication</key>',
    '      <array>',
    '        <dict>',
    '          <key>UISceneConfigurationName</key>',
    '          <string>Default Configuration</string>',
    '        </dict>',
    '      </array>',
  ]

  if (mode === 'spatial' && config.supportsVolume) {
    sceneRoles.push(
      '      <key>UIWindowSceneSessionRoleVolumetricApplication</key>',
      '      <array>',
      '        <dict>',
      '          <key>UISceneConfigurationName</key>',
      '          <string>Volumetric Configuration</string>',
      '        </dict>',
      '      </array>',
    )
  }

  const lines: string[] = [
    `  <key>CFBundleDisplayName</key>`,
    `  <string>${escapeXml(config.appName)}</string>`,
    `  <key>CFBundleName</key>`,
    `  <string>${escapeXml(config.appName)}</string>`,
    `  <key>CFBundleIdentifier</key>`,
    `  <string>${escapeXml(config.bundleId)}</string>`,
    `  <key>CFBundleShortVersionString</key>`,
    `  <string>${escapeXml(config.version)}</string>`,
    `  <key>CFBundleVersion</key>`,
    `  <string>${escapeXml(buildNum)}</string>`,
    `  <key>CFBundlePackageType</key>`,
    `  <string>APPL</string>`,
    `  <key>MinimumOSVersion</key>`,
    `  <string>${escapeXml(minOs)}</string>`,
    `  <key>UIDeviceFamily</key>`,
    `  <array>`,
    ...families.map(f => `    <integer>${f}</integer>`),
    `  </array>`,
    `  <key>UIApplicationSceneManifest</key>`,
    `  <dict>`,
    `    <key>UIApplicationPreferredDefaultSceneSessionRole</key>`,
    `    <string>${mode === 'spatial' && config.supportsVolume ? 'UIWindowSceneSessionRoleVolumetricApplication' : 'UIWindowSceneSessionRoleApplication'}</string>`,
    `    <key>UIApplicationSupportsMultipleScenes</key>`,
    `    <true/>`,
    `    <key>UISceneConfigurations</key>`,
    `    <dict>`,
    ...sceneRoles,
    `    </dict>`,
    `  </dict>`,
  ]

  if (mode === 'spatial' && config.supportsImmersiveSpace) {
    lines.push(
      '  <key>UISceneInitialImmersionStyle</key>',
      '  <string>UIImmersionStyleMixed</string>',
    )
  }

  if (config.handTrackingUsageDescription) {
    lines.push(
      '  <key>NSHandsTrackingUsageDescription</key>',
      `  <string>${escapeXml(config.handTrackingUsageDescription)}</string>`,
    )
  }

  if (config.worldSensingUsageDescription) {
    lines.push(
      '  <key>NSWorldSensingUsageDescription</key>',
      `  <string>${escapeXml(config.worldSensingUsageDescription)}</string>`,
    )
  }

  return plistWrapper(lines.join('\n'))
}

export function renderVisionOsEntitlements(config: VisionOsBuildConfig): string {
  const errors = validateVisionOsConfig(config)
  if (errors.length) throw new Error(`Invalid visionOS configuration: ${errors.join('; ')}`)

  const lines: string[] = [
    '  <key>com.apple.security.app-sandbox</key>',
    '  <true/>',
    '  <key>com.apple.security.network.client</key>',
    '  <true/>',
  ]

  if (config.teamId) {
    lines.push(
      '  <key>com.apple.developer.team-identifier</key>',
      `  <string>${escapeXml(config.teamId)}</string>`,
    )
  }

  return plistWrapper(lines.join('\n'))
}

export function buildVisionOsPlan(
  config: VisionOsBuildConfig,
  options: { readonly outDir?: string, readonly configuration?: 'Debug' | 'Release' } = {},
): ApplePlatformBuildPlan {
  const errors = validateVisionOsConfig(config)
  if (errors.length) throw new Error(`Invalid visionOS configuration: ${errors.join('; ')}`)

  const sdk = config.sdk ?? 'xros'
  const configuration = options.configuration ?? 'Release'
  const scheme = config.appName.replace(/[^A-Za-z0-9_-]/g, '') || 'StacksVisionApp'
  const destination = sdk === 'xrsimulator' ? 'generic/platform=visionOS Simulator' : 'generic/platform=visionOS'
  const outDir = resolve(options.outDir ?? 'storage/framework/desktop/visionos')
  const archivePath = join(outDir, `${scheme}.xcarchive`)

  const xcodebuildArgs = [
    'archive',
    '-scheme',
    scheme,
    '-sdk',
    sdk,
    '-destination',
    destination,
    '-configuration',
    configuration,
    '-archivePath',
    archivePath,
    ...(config.teamId ? [`DEVELOPMENT_TEAM=${config.teamId}`] : ['CODE_SIGNING_ALLOWED=NO']),
  ]

  return {
    platform: 'visionos',
    sdk,
    destination,
    configuration,
    scheme,
    archivePath,
    xcodebuildArgs,
    infoPlist: renderVisionOsInfoPlist(config),
    entitlements: renderVisionOsEntitlements(config),
    metadata: {
      mode: config.mode ?? 'ipad-compat',
      minimumOsVersion: config.minimumOsVersion ?? '2.0',
      supportsVolume: Boolean(config.supportsVolume),
      supportsImmersiveSpace: Boolean(config.supportsImmersiveSpace),
      deviceFamily: (config.mode ?? 'ipad-compat') === 'ipad-compat' ? [2, 7] : [7],
    },
  }
}

// ============================================================================
// tvOS Target (#875)
// ============================================================================

export interface TvOsOverscanInsets {
  readonly top: number
  readonly right: number
  readonly bottom: number
  readonly left: number
}

export const DEFAULT_TVOS_OVERSCAN_INSETS: TvOsOverscanInsets = {
  top: 60,
  right: 90,
  bottom: 60,
  left: 90,
}

export interface TvOsTopShelfConfig {
  readonly style: 'sectioned' | 'inset' | 'carousel'
  readonly extensionBundleId?: string
}

export interface TvOsBuildConfig {
  readonly appName: string
  readonly bundleId: string
  readonly version: string
  readonly buildNumber?: string
  readonly minimumOsVersion?: string
  readonly sdk?: 'appletvos' | 'appletvsimulator'
  readonly teamId?: string
  /** Native Craft screens required because tvOS prohibits public WKWebView apps. */
  readonly nativeScreens?: Readonly<Record<string, string>>
  /** Explicitly rejected on tvOS (fails closed). */
  readonly useWebView?: boolean
  readonly overscanSafeInsets?: TvOsOverscanInsets
  readonly topShelf?: TvOsTopShelfConfig
  /** Layered App Icon stack (2 to 5 layers per Apple TV HIG). */
  readonly layeredAppIcon?: { readonly layers: readonly string[] }
}

export function validateTvOsConfig(config: TvOsBuildConfig): string[] {
  const errors: string[] = []
  if (!config.appName?.trim()) errors.push('appName is required')
  if (!BUNDLE_ID_RE.test(config.bundleId)) errors.push(`bundleId must be a reverse-DNS identifier (got "${config.bundleId}")`)
  if (!VERSION_RE.test(config.version)) errors.push(`version must be numeric X.Y or X.Y.Z (got "${config.version}")`)
  if (config.teamId && !TEAM_ID_RE.test(config.teamId)) errors.push('teamId must be a 10-character Apple Developer Team ID')
  if (config.useWebView)
    errors.push('tvOS does not allow public WKWebView apps; disable useWebView and configure nativeScreens instead')
  if (!config.nativeScreens || Object.keys(config.nativeScreens).length === 0)
    errors.push('tvOS requires at least one native Craft screen in nativeScreens (WebView-only apps are unsupported on tvOS)')
  if (config.topShelf?.extensionBundleId && !config.topShelf.extensionBundleId.startsWith(`${config.bundleId}.`))
    errors.push('topShelf.extensionBundleId must be prefixed by bundleId')

  if (config.layeredAppIcon) {
    const count = config.layeredAppIcon.layers.length
    if (count < 2 || count > 5)
      errors.push(`tvOS layeredAppIcon requires between 2 and 5 image layers (got ${count})`)
  }

  return errors
}

export function renderTvOsInfoPlist(config: TvOsBuildConfig): string {
  const errors = validateTvOsConfig(config)
  if (errors.length) throw new Error(`Invalid tvOS configuration: ${errors.join('; ')}`)

  const minOs = config.minimumOsVersion ?? '18.0'
  const buildNum = config.buildNumber ?? '1'
  const insets = config.overscanSafeInsets ?? DEFAULT_TVOS_OVERSCAN_INSETS

  const lines: string[] = [
    `  <key>CFBundleDisplayName</key>`,
    `  <string>${escapeXml(config.appName)}</string>`,
    `  <key>CFBundleName</key>`,
    `  <string>${escapeXml(config.appName)}</string>`,
    `  <key>CFBundleIdentifier</key>`,
    `  <string>${escapeXml(config.bundleId)}</string>`,
    `  <key>CFBundleShortVersionString</key>`,
    `  <string>${escapeXml(config.version)}</string>`,
    `  <key>CFBundleVersion</key>`,
    `  <string>${escapeXml(buildNum)}</string>`,
    `  <key>CFBundlePackageType</key>`,
    `  <string>APPL</string>`,
    `  <key>MinimumOSVersion</key>`,
    `  <string>${escapeXml(minOs)}</string>`,
    `  <key>UIDeviceFamily</key>`,
    `  <array>`,
    `    <integer>3</integer>`,
    `  </array>`,
    `  <key>UIRequiredDeviceCapabilities</key>`,
    `  <array>`,
    `    <string>arm64</string>`,
    `  </array>`,
    `  <key>StacksTvOverscanInsets</key>`,
    `  <dict>`,
    `    <key>top</key><integer>${Math.max(0, Math.round(insets.top))}</integer>`,
    `    <key>right</key><integer>${Math.max(0, Math.round(insets.right))}</integer>`,
    `    <key>bottom</key><integer>${Math.max(0, Math.round(insets.bottom))}</integer>`,
    `    <key>left</key><integer>${Math.max(0, Math.round(insets.left))}</integer>`,
    `  </dict>`,
  ]

  if (config.topShelf) {
    lines.push(
      '  <key>StacksTvTopShelfStyle</key>',
      `  <string>${escapeXml(config.topShelf.style)}</string>`,
    )
  }

  return plistWrapper(lines.join('\n'))
}

export function renderTvOsEntitlements(config: TvOsBuildConfig): string {
  const errors = validateTvOsConfig(config)
  if (errors.length) throw new Error(`Invalid tvOS configuration: ${errors.join('; ')}`)

  const lines: string[] = [
    '  <key>com.apple.security.network.client</key>',
    '  <true/>',
  ]

  if (config.teamId) {
    lines.push(
      '  <key>com.apple.developer.team-identifier</key>',
      `  <string>${escapeXml(config.teamId)}</string>`,
    )
  }

  return plistWrapper(lines.join('\n'))
}

export function buildTvOsPlan(
  config: TvOsBuildConfig,
  options: { readonly outDir?: string, readonly configuration?: 'Debug' | 'Release' } = {},
): ApplePlatformBuildPlan {
  const errors = validateTvOsConfig(config)
  if (errors.length) throw new Error(`Invalid tvOS configuration: ${errors.join('; ')}`)

  const sdk = config.sdk ?? 'appletvos'
  const configuration = options.configuration ?? 'Release'
  const scheme = config.appName.replace(/[^A-Za-z0-9_-]/g, '') || 'StacksTvApp'
  const destination = sdk === 'appletvsimulator' ? 'generic/platform=tvOS Simulator' : 'generic/platform=tvOS'
  const outDir = resolve(options.outDir ?? 'storage/framework/desktop/tvos')
  const archivePath = join(outDir, `${scheme}.xcarchive`)

  const xcodebuildArgs = [
    'archive',
    '-scheme',
    scheme,
    '-sdk',
    sdk,
    '-destination',
    destination,
    '-configuration',
    configuration,
    '-archivePath',
    archivePath,
    ...(config.teamId ? [`DEVELOPMENT_TEAM=${config.teamId}`] : ['CODE_SIGNING_ALLOWED=NO']),
  ]

  return {
    platform: 'tvos',
    sdk,
    destination,
    configuration,
    scheme,
    archivePath,
    xcodebuildArgs,
    infoPlist: renderTvOsInfoPlist(config),
    entitlements: renderTvOsEntitlements(config),
    metadata: {
      minimumOsVersion: config.minimumOsVersion ?? '18.0',
      screens: Object.keys(config.nativeScreens ?? {}),
      overscanSafeInsets: config.overscanSafeInsets ?? DEFAULT_TVOS_OVERSCAN_INSETS,
      ...(config.topShelf ? { topShelf: config.topShelf } : {}),
      ...(config.layeredAppIcon ? { layeredIconLayers: config.layeredAppIcon.layers.length } : {}),
      webkitAllowed: false,
    },
  }
}

export function writeApplePlatformPlanArtifacts(plan: ApplePlatformBuildPlan, outDir: string): {
  readonly infoPlistPath: string
  readonly entitlementsPath: string
  readonly planPath: string
} {
  const dir = resolve(outDir)
  mkdirSync(dir, { recursive: true })
  const infoPlistPath = join(dir, 'Info.plist')
  const entitlementsPath = join(dir, `${plan.platform}.entitlements`)
  const planPath = join(dir, 'build-plan.json')
  writeFileSync(infoPlistPath, plan.infoPlist, 'utf8')
  writeFileSync(entitlementsPath, plan.entitlements, 'utf8')
  writeFileSync(planPath, `${JSON.stringify({
    platform: plan.platform,
    sdk: plan.sdk,
    destination: plan.destination,
    configuration: plan.configuration,
    scheme: plan.scheme,
    archivePath: plan.archivePath,
    xcodebuildArgs: plan.xcodebuildArgs,
    metadata: plan.metadata,
  }, null, 2)}\n`, 'utf8')
  return { infoPlistPath, entitlementsPath, planPath }
}

// ============================================================================
// 10-Foot Directional Focus Navigation Engine (tvOS / Remote UIs, #875)
// ============================================================================

export type FocusDirection = 'up' | 'down' | 'left' | 'right'

export interface FocusNode {
  readonly id: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly disabled?: boolean
  readonly group?: string
  readonly neighbors?: Partial<Record<FocusDirection, string>>
}

export interface FocusNavigator {
  readonly register: (node: FocusNode) => void
  readonly unregister: (id: string) => void
  readonly currentId: () => string | null
  readonly focus: (id: string) => boolean
  readonly move: (direction: FocusDirection) => string | null
  readonly onChange: (listener: (focusedId: string | null) => void) => () => void
  readonly nodes: () => readonly FocusNode[]
}

/**
 * Deterministic 4-way directional focus engine for tvOS remote navigation.
 * Explicit `neighbors` win when enabled; otherwise picks the nearest
 * geometrically aligned candidate in the requested direction.
 */
export function createFocusNavigator(initialNodes: readonly FocusNode[] = [], initialFocusId?: string): FocusNavigator {
  const map = new Map<string, FocusNode>()
  const listeners = new Set<(focusedId: string | null) => void>()
  let activeId: string | null = null

  const notify = (): void => {
    for (const listener of listeners) listener(activeId)
  }

  for (const node of initialNodes) map.set(node.id, node)

  if (initialFocusId && map.has(initialFocusId) && !map.get(initialFocusId)!.disabled) {
    activeId = initialFocusId
  }
  else {
    const first = [...map.values()].find(n => !n.disabled)
    activeId = first ? first.id : null
  }

  function center(node: FocusNode): { cx: number, cy: number } {
    return { cx: node.x + node.width / 2, cy: node.y + node.height / 2 }
  }

  function findSpatialNeighbor(origin: FocusNode, direction: FocusDirection): FocusNode | null {
    const o = center(origin)
    let best: FocusNode | null = null
    let bestScore = Number.POSITIVE_INFINITY

    for (const candidate of map.values()) {
      if (candidate.id === origin.id || candidate.disabled) continue

      const c = center(candidate)
      const dx = c.cx - o.cx
      const dy = c.cy - o.cy

      let primary = 0
      let orthogonal = 0

      if (direction === 'right') {
        if (dx <= 0) continue

        primary = dx
        orthogonal = Math.abs(dy)
      }
      else if (direction === 'left') {
        if (dx >= 0) continue

        primary = -dx
        orthogonal = Math.abs(dy)
      }
      else if (direction === 'down') {
        if (dy <= 0) continue

        primary = dy
        orthogonal = Math.abs(dx)
      }
      else {
        if (dy >= 0) continue

        primary = -dy
        orthogonal = Math.abs(dx)
      }

      // Strongly prefer aligned rows/columns (orthogonal offset weighted 3x).
      const score = primary + orthogonal * 3

      if (score < bestScore) {
        bestScore = score
        best = candidate
      }
    }

    return best
  }

  return {
    register(node) {
      map.set(node.id, node)

      if (activeId === null && !node.disabled) {
        activeId = node.id
        notify()
      }
    },
    unregister(id) {
      map.delete(id)

      if (activeId === id) {
        const next = [...map.values()].find(n => !n.disabled)
        activeId = next ? next.id : null
        notify()
      }
    },
    currentId() {
      return activeId
    },
    focus(id) {
      const target = map.get(id)
      if (!target || target.disabled) return false

      if (activeId !== id) {
        activeId = id
        notify()
      }

      return true
    },
    move(direction) {
      if (!activeId) {
        const first = [...map.values()].find(n => !n.disabled)
        if (!first) return null

        activeId = first.id
        notify()
        return activeId
      }

      const origin = map.get(activeId)
      if (!origin) return null

      const explicitId = origin.neighbors?.[direction]

      if (explicitId) {
        const explicitTarget = map.get(explicitId)

        if (explicitTarget && !explicitTarget.disabled) {
          activeId = explicitTarget.id
          notify()
          return activeId
        }
      }

      const spatial = findSpatialNeighbor(origin, direction)
      if (!spatial) return activeId

      activeId = spatial.id
      notify()
      return activeId
    },
    onChange(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    nodes() {
      return [...map.values()]
    },
  }
}

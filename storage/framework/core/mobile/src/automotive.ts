/**
 * CarPlay and Android Auto Declarative Template Surface (stacksjs/stacks#878)
 *
 * Neither CarPlay nor Android Auto allows arbitrary web views. Both platforms
 * require category-restricted extensions that submit structured templates
 * (lists, grids, maps, tab bars, now-playing) subject to strict driver-distraction
 * depth and item limits. This module provides validated template builders plus
 * Apple CarPlay (entitlements, Info.plist scene manifest, Swift delegate) and
 * Android Auto (CarAppService manifest, Kotlin session/screen) generators.
 */

export type AutomotiveCategory =
  | 'audio'
  | 'navigation'
  | 'communication'
  | 'ev-charging'
  | 'parking'
  | 'quick-food-ordering'
  | 'driving-task'

export const CARPLAY_CATEGORY_ENTITLEMENTS: Readonly<Record<AutomotiveCategory, string>> = {
  'audio': 'com.apple.developer.carplay-audio',
  'navigation': 'com.apple.developer.carplay-maps',
  'communication': 'com.apple.developer.carplay-messaging',
  'ev-charging': 'com.apple.developer.carplay-charging',
  'parking': 'com.apple.developer.carplay-parking',
  'quick-food-ordering': 'com.apple.developer.carplay-quick-ordering',
  'driving-task': 'com.apple.developer.carplay-driving-task',
}

export const ANDROID_AUTO_CATEGORIES: Readonly<Record<AutomotiveCategory, string>> = {
  'audio': 'androidx.car.app.category.MEDIA',
  'navigation': 'androidx.car.app.category.NAVIGATION',
  'communication': 'androidx.car.app.category.MESSAGING',
  'ev-charging': 'androidx.car.app.category.CHARGING',
  'parking': 'androidx.car.app.category.PARKING',
  'quick-food-ordering': 'androidx.car.app.category.POI',
  'driving-task': 'androidx.car.app.category.POI',
}

export const AUTOMOTIVE_LIMITS = {
  maxTemplateStackDepth: 5,
  maxListItemsPerSection: 12,
  maxListSections: 4,
  maxGridButtons: 8,
  maxTabs: 4,
} as const

export interface CarListItem {
  readonly id: string
  readonly title: string
  readonly subtitle?: string
  readonly imageSystemName?: string
  readonly actionId?: string
}

export interface CarListSection {
  readonly header?: string
  readonly items: readonly CarListItem[]
}

export interface CarListTemplate {
  readonly kind: 'list'
  readonly id: string
  readonly title: string
  readonly sections: readonly CarListSection[]
}

export interface CarGridButton {
  readonly id: string
  readonly title: string
  readonly imageSystemName: string
  readonly actionId?: string
}

export interface CarGridTemplate {
  readonly kind: 'grid'
  readonly id: string
  readonly title: string
  readonly buttons: readonly CarGridButton[]
}

export interface CarNowPlayingTemplate {
  readonly kind: 'now-playing'
  readonly id: string
  readonly title: string
  readonly upNextEnabled?: boolean
  readonly albumArtistButtonEnabled?: boolean
}

export interface CarMapTemplate {
  readonly kind: 'map'
  readonly id: string
  readonly title: string
  readonly showNavigationAlerts?: boolean
  readonly routingEnabled?: boolean
}

export interface CarTabBarTemplate {
  readonly kind: 'tab-bar'
  readonly id: string
  readonly tabs: readonly Exclude<CarTemplate, CarTabBarTemplate>[]
}

export type CarTemplate =
  | CarListTemplate
  | CarGridTemplate
  | CarNowPlayingTemplate
  | CarMapTemplate
  | CarTabBarTemplate

export interface AutomotiveAppConfig {
  readonly appName: string
  readonly bundleId: string
  readonly androidPackage: string
  readonly categories: readonly AutomotiveCategory[]
  readonly minAndroidCarApiLevel?: number
  readonly sceneDelegateClass?: string
  readonly androidServiceClass?: string
  readonly rootTemplate: CarTemplate
  readonly allowedTemplates?: readonly CarTemplate[]
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function escapeStringLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

export function carListTemplate(input: Omit<CarListTemplate, 'kind'>): CarListTemplate {
  if (!input.id.trim() || !input.title.trim())
    throw new Error('CarListTemplate requires non-empty id and title')
  if (input.sections.length === 0 || input.sections.length > AUTOMOTIVE_LIMITS.maxListSections)
    throw new Error(`CarListTemplate supports 1..${AUTOMOTIVE_LIMITS.maxListSections} sections (got ${input.sections.length})`)

  for (const section of input.sections) {
    if (section.items.length > AUTOMOTIVE_LIMITS.maxListItemsPerSection)
      throw new Error(`CarListTemplate section exceeds driver-distraction cap of ${AUTOMOTIVE_LIMITS.maxListItemsPerSection} items`)
  }

  return { kind: 'list', ...input }
}

export function carGridTemplate(input: Omit<CarGridTemplate, 'kind'>): CarGridTemplate {
  if (!input.id.trim() || !input.title.trim())
    throw new Error('CarGridTemplate requires non-empty id and title')
  if (input.buttons.length === 0 || input.buttons.length > AUTOMOTIVE_LIMITS.maxGridButtons)
    throw new Error(`CarGridTemplate supports 1..${AUTOMOTIVE_LIMITS.maxGridButtons} buttons (got ${input.buttons.length})`)

  return { kind: 'grid', ...input }
}

export function carNowPlayingTemplate(input: Omit<CarNowPlayingTemplate, 'kind'>): CarNowPlayingTemplate {
  if (!input.id.trim() || !input.title.trim())
    throw new Error('CarNowPlayingTemplate requires non-empty id and title')

  return { kind: 'now-playing', ...input }
}

export function carMapTemplate(input: Omit<CarMapTemplate, 'kind'>): CarMapTemplate {
  if (!input.id.trim() || !input.title.trim())
    throw new Error('CarMapTemplate requires non-empty id and title')

  return { kind: 'map', ...input }
}

export function carTabBarTemplate(input: Omit<CarTabBarTemplate, 'kind'>): CarTabBarTemplate {
  if (!input.id.trim())
    throw new Error('CarTabBarTemplate requires non-empty id')
  if (input.tabs.length === 0 || input.tabs.length > AUTOMOTIVE_LIMITS.maxTabs)
    throw new Error(`CarTabBarTemplate supports 1..${AUTOMOTIVE_LIMITS.maxTabs} tabs (got ${input.tabs.length})`)

  return { kind: 'tab-bar', ...input }
}

function collectTemplateKinds(template: CarTemplate, depth = 1): { kinds: Set<CarTemplate['kind']>, maxDepth: number } {
  const kinds = new Set<CarTemplate['kind']>([template.kind])
  let maxDepth = depth

  if (template.kind === 'tab-bar') {
    for (const tab of template.tabs) {
      const sub = collectTemplateKinds(tab, depth + 1)
      for (const k of sub.kinds) kinds.add(k)
      maxDepth = Math.max(maxDepth, sub.maxDepth)
    }
  }

  return { kinds, maxDepth }
}

export function validateAutomotiveConfig(config: AutomotiveAppConfig): string[] {
  const errors: string[] = []
  if (!config.appName?.trim()) errors.push('appName is required')
  if (!/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(config.bundleId))
    errors.push(`Invalid iOS bundleId "${config.bundleId}"`)
  if (!/^[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(config.androidPackage))
    errors.push(`Invalid Android package "${config.androidPackage}"`)
  if (!config.categories || config.categories.length === 0)
    errors.push('At least one approved CarPlay / Android Auto category is required (general-purpose apps are not permitted)')

  for (const category of config.categories ?? []) {
    if (!CARPLAY_CATEGORY_ENTITLEMENTS[category])
      errors.push(`Unsupported automotive category "${String(category)}"`)
  }

  const allTemplates = [config.rootTemplate, ...(config.allowedTemplates ?? [])]
  const usedKinds = new Set<CarTemplate['kind']>()

  for (const tpl of allTemplates) {
    const info = collectTemplateKinds(tpl)
    if (info.maxDepth > AUTOMOTIVE_LIMITS.maxTemplateStackDepth)
      errors.push(`Template "${tpl.id}" exceeds maximum stack depth of ${AUTOMOTIVE_LIMITS.maxTemplateStackDepth}`)
    for (const k of info.kinds) usedKinds.add(k)
  }

  if (usedKinds.has('map') && !config.categories.includes('navigation') && !config.categories.includes('ev-charging') && !config.categories.includes('parking'))
    errors.push('CarMapTemplate requires category "navigation", "ev-charging", or "parking"')
  if (usedKinds.has('now-playing') && !config.categories.includes('audio'))
    errors.push('CarNowPlayingTemplate requires category "audio"')

  const minApi = config.minAndroidCarApiLevel ?? 1
  if (!Number.isSafeInteger(minApi) || minApi < 1 || minApi > 8)
    errors.push(`minAndroidCarApiLevel must be an integer between 1 and 8 (got ${minApi})`)

  return errors
}

export function renderCarPlayEntitlements(config: AutomotiveAppConfig): string {
  const errors = validateAutomotiveConfig(config)
  if (errors.length) throw new Error(`Invalid automotive configuration: ${errors.join('; ')}`)

  const entitlements = [...new Set(config.categories.map(c => CARPLAY_CATEGORY_ENTITLEMENTS[c]))].sort()
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    ...entitlements.flatMap(key => [`  <key>${escapeXml(key)}</key>`, '  <true/>']),
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

export function renderCarPlaySceneManifest(config: AutomotiveAppConfig): string {
  const errors = validateAutomotiveConfig(config)
  if (errors.length) throw new Error(`Invalid automotive configuration: ${errors.join('; ')}`)

  const delegateClass = config.sceneDelegateClass ?? 'StacksCarPlaySceneDelegate'
  return [
    '  <key>CPTemplateApplicationSceneSessionRoleApplication</key>',
    '  <array>',
    '    <dict>',
    '      <key>UISceneClassName</key>',
    '      <string>CPTemplateApplicationScene</string>',
    '      <key>UISceneConfigurationName</key>',
    `      <string>${escapeXml(config.appName)}CarPlay</string>`,
    '      <key>UISceneDelegateClassName</key>',
    `      <string>$(PRODUCT_MODULE_NAME).${escapeXml(delegateClass)}</string>`,
    '    </dict>',
    '  </array>',
    '',
  ].join('\n')
}

export function renderCarPlaySwiftDelegate(config: AutomotiveAppConfig): string {
  const errors = validateAutomotiveConfig(config)
  if (errors.length) throw new Error(`Invalid automotive configuration: ${errors.join('; ')}`)

  const delegateClass = config.sceneDelegateClass ?? 'StacksCarPlaySceneDelegate'
  const root = config.rootTemplate

  function swiftExpr(tpl: CarTemplate): string {
    if (tpl.kind === 'list') {
      const sections = tpl.sections.map((section) => {
        const items = section.items.map(item =>
          `CPListItem(text: "${escapeStringLiteral(item.title)}", detailText: ${item.subtitle ? `"${escapeStringLiteral(item.subtitle)}"` : 'nil'})`,
        )
        return `CPListSection(items: [${items.join(', ')}], header: ${section.header ? `"${escapeStringLiteral(section.header)}"` : 'nil'}, sectionIndexTitle: nil)`
      })
      return `CPListTemplate(title: "${escapeStringLiteral(tpl.title)}", sections: [${sections.join(', ')}])`
    }

    if (tpl.kind === 'grid') {
      const buttons = tpl.buttons.map(btn =>
        `CPGridButton(titleVariants: ["${escapeStringLiteral(btn.title)}"], image: UIImage(systemName: "${escapeStringLiteral(btn.imageSystemName)}") ?? UIImage()) { _ in }`,
      )
      return `CPGridTemplate(title: "${escapeStringLiteral(tpl.title)}", gridButtons: [${buttons.join(', ')}])`
    }

    if (tpl.kind === 'now-playing')
      return 'CPNowPlayingTemplate.shared'
    if (tpl.kind === 'map')
      return 'CPMapTemplate()'

    const tabs = tpl.tabs.map(swiftExpr)
    return `CPTabBarTemplate(templates: [${tabs.join(', ')}])`
  }

  return [
    'import CarPlay',
    'import UIKit',
    '',
    `final class ${delegateClass}: UIResponder, CPTemplateApplicationSceneDelegate {`,
    '  private var interfaceController: CPInterfaceController?',
    '',
    '  func templateApplicationScene(_ templateApplicationScene: CPTemplateApplicationScene, didConnect interfaceController: CPInterfaceController) {',
    '    self.interfaceController = interfaceController',
    `    let rootTemplate: CPTemplate = ${swiftExpr(root)}`,
    '    interfaceController.setRootTemplate(rootTemplate, animated: true, completion: nil)',
    '  }',
    '',
    '  func templateApplicationScene(_ templateApplicationScene: CPTemplateApplicationScene, didDisconnectInterfaceController interfaceController: CPInterfaceController) {',
    '    self.interfaceController = nil',
    '  }',
    '}',
    '',
  ].join('\n')
}

export function renderAndroidAutoManifestSnippet(config: AutomotiveAppConfig): string {
  const errors = validateAutomotiveConfig(config)
  if (errors.length) throw new Error(`Invalid automotive configuration: ${errors.join('; ')}`)

  const serviceClass = config.androidServiceClass ?? `${config.androidPackage}.StacksCarAppService`
  const minApi = config.minAndroidCarApiLevel ?? 1
  const categories = [...new Set(config.categories.map(c => ANDROID_AUTO_CATEGORIES[c]))].sort()

  return [
    `<meta-data android:name="androidx.car.app.minCarApiLevel" android:value="${minApi}" />`,
    `<service android:name="${escapeXml(serviceClass)}" android:exported="true">`,
    '  <intent-filter>',
    '    <action android:name="androidx.car.app.CarAppService" />',
    ...categories.map(cat => `    <category android:name="${escapeXml(cat)}" />`),
    '  </intent-filter>',
    '</service>',
    '',
  ].join('\n')
}

export function renderAndroidAutoKotlinService(config: AutomotiveAppConfig): string {
  const errors = validateAutomotiveConfig(config)
  if (errors.length) throw new Error(`Invalid automotive configuration: ${errors.join('; ')}`)

  const fqcn = config.androidServiceClass ?? `${config.androidPackage}.StacksCarAppService`
  const className = fqcn.split('.').pop() || 'StacksCarAppService'
  const root = config.rootTemplate
  const title = 'title' in root ? root.title : config.appName

  return [
    `package ${config.androidPackage}`,
    '',
    'import android.content.Intent',
    'import androidx.car.app.CarAppService',
    'import androidx.car.app.CarContext',
    'import androidx.car.app.Screen',
    'import androidx.car.app.Session',
    'import androidx.car.app.model.ItemList',
    'import androidx.car.app.model.ListTemplate',
    'import androidx.car.app.model.Row',
    'import androidx.car.app.model.Template',
    'import androidx.car.app.validation.HostValidator',
    '',
    `class ${className} : CarAppService() {`,
    '  override fun createHostValidator(): HostValidator = HostValidator.ALLOW_ALL_HOSTS_VALIDATOR',
    '  override fun onCreateSession(): Session = object : Session() {',
    '    override fun onCreateScreen(intent: Intent): Screen = StacksCarRootScreen(carContext)',
    '  }',
    '}',
    '',
    'private class StacksCarRootScreen(carContext: CarContext) : Screen(carContext) {',
    '  override fun onGetTemplate(): Template {',
    '    val listBuilder = ItemList.Builder()',
    ...(root.kind === 'list'
      ? root.sections.flatMap(sec => sec.items.map(item =>
          `    listBuilder.addItem(Row.Builder().setTitle("${escapeStringLiteral(item.title)}")${item.subtitle ? `.addText("${escapeStringLiteral(item.subtitle)}")` : ''}.build())`,
        ))
      : [`    listBuilder.addItem(Row.Builder().setTitle("${escapeStringLiteral(title)}").build())`]),
    `    return ListTemplate.Builder().setTitle("${escapeStringLiteral(title)}").setSingleList(listBuilder.build()).build()`,
    '  }',
    '}',
    '',
  ].join('\n')
}

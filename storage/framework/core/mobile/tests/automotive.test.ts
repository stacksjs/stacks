import { describe, expect, test } from 'bun:test'
import {
  AUTOMOTIVE_LIMITS,
  carGridTemplate,
  carListTemplate,
  carMapTemplate,
  carNowPlayingTemplate,
  carTabBarTemplate,
  renderAndroidAutoKotlinService,
  renderAndroidAutoManifestSnippet,
  renderCarPlayEntitlements,
  renderCarPlaySceneManifest,
  renderCarPlaySwiftDelegate,
  validateAutomotiveConfig,
} from '../src/automotive'

describe('CarPlay and Android Auto template surface (#878)', () => {
  const audioList = carListTemplate({
    id: 'library',
    title: 'Podcasts',
    sections: [{
      header: 'Recent',
      items: [
        { id: 'ep1', title: 'Episode 1', subtitle: 'Stacks Engineering' },
        { id: 'ep2', title: 'Episode 2', subtitle: 'Craft Native' },
      ],
    }],
  })

  const audioConfig = {
    appName: 'StacksAudio',
    bundleId: 'com.stacksjs.audio',
    androidPackage: 'com.stacksjs.audio',
    categories: ['audio'] as const,
    minAndroidCarApiLevel: 6,
    rootTemplate: carTabBarTemplate({
      id: 'root-tabs',
      tabs: [
        audioList,
        carNowPlayingTemplate({ id: 'now-playing', title: 'Now Playing', upNextEnabled: true }),
      ],
    }),
  }

  test('enforces driver-distraction item, button, and tab limits', () => {
    expect(() => carListTemplate({
      id: 'too-many',
      title: 'Overflow',
      sections: [{
        items: Array.from({ length: AUTOMOTIVE_LIMITS.maxListItemsPerSection + 1 }, (_, i) => ({
          id: `i-${i}`,
          title: `Item ${i}`,
        })),
      }],
    })).toThrow('driver-distraction cap')

    expect(() => carGridTemplate({
      id: 'big-grid',
      title: 'Grid',
      buttons: Array.from({ length: AUTOMOTIVE_LIMITS.maxGridButtons + 1 }, (_, i) => ({
        id: `b-${i}`,
        title: `Btn ${i}`,
        imageSystemName: 'play.fill',
      })),
    })).toThrow(`1..${AUTOMOTIVE_LIMITS.maxGridButtons}`)
  })

  test('validates category restrictions and template-category compatibility', () => {
    expect(validateAutomotiveConfig(audioConfig)).toEqual([])

    // General-purpose app with no approved category is rejected
    expect(validateAutomotiveConfig({ ...audioConfig, categories: [] }).some(e => e.includes('general-purpose'))).toBe(true)

    // Map template without navigation/charging/parking category is rejected
    expect(validateAutomotiveConfig({
      ...audioConfig,
      rootTemplate: carMapTemplate({ id: 'map', title: 'Map' }),
    }).some(e => e.includes('CarMapTemplate requires category'))).toBe(true)

    // Now-playing template without audio category is rejected
    expect(validateAutomotiveConfig({
      ...audioConfig,
      categories: ['navigation'],
      rootTemplate: carNowPlayingTemplate({ id: 'np', title: 'Playing' }),
    }).some(e => e.includes('CarNowPlayingTemplate requires category "audio"'))).toBe(true)
  })

  test('renders Apple CarPlay entitlements, scene manifest, and Swift CPTemplateApplicationSceneDelegate', () => {
    const entitlements = renderCarPlayEntitlements(audioConfig)
    expect(entitlements).toContain('<key>com.apple.developer.carplay-audio</key>')

    const scene = renderCarPlaySceneManifest(audioConfig)
    expect(scene).toContain('CPTemplateApplicationSceneSessionRoleApplication')
    expect(scene).toContain('StacksCarPlaySceneDelegate')

    const swift = renderCarPlaySwiftDelegate(audioConfig)
    expect(swift).toContain('import CarPlay')
    expect(swift).toContain('CPTabBarTemplate')
    expect(swift).toContain('CPNowPlayingTemplate.shared')
    expect(swift).toContain('Episode 1')
  })

  test('renders Android Auto CarAppService manifest snippet and Kotlin service', () => {
    const manifest = renderAndroidAutoManifestSnippet(audioConfig)
    expect(manifest).toContain('androidx.car.app.minCarApiLevel')
    expect(manifest).toContain('android:value="6"')
    expect(manifest).toContain('androidx.car.app.category.MEDIA')

    const kotlin = renderAndroidAutoKotlinService({ ...audioConfig, rootTemplate: audioList })
    expect(kotlin).toContain('class StacksCarAppService : CarAppService()')
    expect(kotlin).toContain('setTitle("Episode 1")')
  })
})

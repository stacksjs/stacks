import type { Font } from 'ts-images'
import type { ImagesConfig } from '@stacksjs/types'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { createImageData, encode, getMetadata } from 'ts-images'
import { generateAppStoreScreenshotSet } from '../src/app-store'
import { generateAppIconSet, resolveCanonicalAppIcon, syncWebFavicons, validateWebFavicons } from '../src/app-icons'
import { generateImages } from '../src/generate'
import { resolveFontPath } from '../src/fonts'
import { drawsGlyphs } from '../src/fonts'
import { renderOnDemandSocialCard, socialCardName, socialMetaTags, textSizes } from '../src/social'
import { generateSocialCardSet } from '../src/social'
import { background, color, device, markPainter, themed, trimTransparentEdges } from '../src/theme'

describe('theme translation', () => {
  test('reads colours out of configuration strings', () => {
    expect(color('#ef4444')).toEqual({ r: 239, g: 68, b: 68, a: 1 })
    expect(color(undefined)).toBeUndefined()
  })

  test('carries a background through with its colours parsed', () => {
    const result = background({
      color: '#120b0c',
      gradient: { angle: 165, stops: [{ offset: 0, color: '#120b0c' }, { offset: 1, color: '#1e1214' }] },
      glows: [{ x: 0.84, y: 0.08, radius: 0.62, color: '#ef444438' }],
    })

    expect(result?.color).toEqual({ r: 18, g: 11, b: 12, a: 1 })
    expect(result?.gradient?.angle).toBe(165)
    expect(result?.gradient?.stops[0]!.color).toEqual({ r: 18, g: 11, b: 12, a: 1 })
    expect(result?.glows?.[0]!.color.a).toBeCloseTo(0.22, 1)
  })

  test('distinguishes "no shadow" from "the default shadow"', () => {
    // `false` means none; an absent key means the renderer's default.
    expect(device({ shadow: false })?.shadow).toBeUndefined()
    expect(device({})?.shadow).toEqual({ color: undefined })
    expect(device({ shadow: { blur: 40, color: '#000000' } })?.shadow).toEqual({
      blur: 40,
      color: { r: 0, g: 0, b: 0, a: 1 },
    })
  })

  test('lets a generator override the shared palette', () => {
    const images: ImagesConfig = { color: '#ffffff', brand: 'Stacks', device: { radius: 0.1 } }
    const merged = themed(images, { color: '#000000', enabled: true })

    expect(merged.color).toBe('#000000')
    expect(merged.brand).toBe('Stacks')
    expect(merged.device).toEqual({ radius: 0.1 })
  })

  // `accent` and `markPlate` were declared on the config and then dropped
  // here, so setting either at the top level did nothing at all: the eyebrow
  // came out in the renderer's built-in orange, and a white plate went down
  // behind a white wordmark and hid it. Both are silent — the card renders,
  // it is just wrong — so they are worth pinning.
  test('inherits the accent', () => {
    expect(themed({ accent: '#5dd37c' }, { enabled: true }).accent).toBe('#5dd37c')
  })

  test('lets a generator override the accent', () => {
    expect(themed({ accent: '#5dd37c' }, { accent: '#ff0000' }).accent).toBe('#ff0000')
  })

  test('inherits the mark plate alongside the mark', () => {
    const images: ImagesConfig = { mark: 'logo.png', markPlate: false }
    const merged = themed(images, { enabled: true })

    expect(merged.mark).toBe('logo.png')
    expect(merged.markPlate).toBe(false)
  })

  test('carries a deliberate `false` plate rather than treating it as unset', () => {
    // `?? ` would fall through to the shared value here and quietly put the
    // plate back, which is the opposite of what the section asked for.
    expect(themed({ markPlate: '#ffffff' }, { markPlate: false }).markPlate).toBe(false)
  })

  test('falls back to the shared plate when a section says nothing', () => {
    expect(themed({ markPlate: '#ffffff' }, { enabled: true }).markPlate).toBe('#ffffff')
  })
})

describe('an SVG mark', () => {
  // A 2:1 wordmark inside a padded viewBox, ink that turns white in dark mode.
  const logo = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 20">
    <style>.ink { fill: #102030 } @media (prefers-color-scheme: dark) { .ink { fill: #ffffff } }</style>
    <rect class="ink" x="10" y="5" width="20" height="10" />
  </svg>`
  const root = resolve(import.meta.dir, '.svg-mark-fixture')
  beforeAll(async () => {
    await mkdir(root, { recursive: true })
    await writeFile(resolve(root, 'logo.svg'), logo)
  })
  afterAll(() => rm(root, { recursive: true, force: true }))

  const drawn = async (colorScheme?: 'light' | 'dark') => {
    const mark = (await markPainter('logo.svg', root, { colorScheme }))!
    const canvas = createImageData(200, 100)
    mark.draw(canvas, { x: 0, y: 0, size: 100, width: 200 })
    return { mark, canvas }
  }

  test('keeps the drawing\'s own proportions, without the viewBox\'s padding', async () => {
    const { mark } = await drawn()
    expect(mark.aspect).toBeCloseTo(2, 1)
  })

  test('fills the box it is given, drawn at that size', async () => {
    const { canvas } = await drawn()
    const at = (x: number, y: number) => Array.from(canvas.data.slice((y * 200 + x) * 4, (y * 200 + x) * 4 + 4))
    expect(at(100, 50)).toEqual([0x10, 0x20, 0x30, 255])
    expect(at(4, 4)[3]).toBe(255)
  })

  test('draws its dark rules for a dark card', async () => {
    const { canvas } = await drawn('dark')
    expect(Array.from(canvas.data.slice((50 * 200 + 100) * 4, (50 * 200 + 100) * 4 + 4))).toEqual([255, 255, 255, 255])
  })
})

describe('socialCardName', () => {
  test('keeps the root card on the stable `og` name', () => {
    expect(socialCardName('/')).toBe('og')
    expect(socialCardName('')).toBe('og')
  })

  test('flattens a route into a recognisable file name', () => {
    expect(socialCardName('/features/popups')).toBe('features-popups')
    expect(socialCardName('/privacy/')).toBe('privacy')
    expect(socialCardName('/Features')).toBe('features')
  })
})

describe('socialMetaTags', () => {
  const card = {
    path: '/',
    name: 'og',
    files: { og: '/tmp/og.jpg', square: '/tmp/og-square.jpg' },
    urls: { og: '/social/og.jpg', square: '/social/og-square.jpg' },
    width: 1200,
    height: 630,
    title: 'Ads gone before the page "loads".',
  }

  test('declares the primary card with its dimensions', () => {
    const tags = socialMetaTags(card, 'https://example.com/')

    expect(tags).toContain('<meta property="og:image" content="https://example.com/social/og.jpg">')
    expect(tags).toContain('<meta property="og:image:width" content="1200">')
    expect(tags).toContain('<meta property="og:image:height" content="630">')
    expect(tags).toContain('<meta property="og:image:type" content="image/jpeg">')
  })

  test('asks for the large card rather than the default thumbnail', () => {
    // `summary` renders a small square no matter how good the image is.
    expect(socialMetaTags(card, 'https://example.com')).toContain('<meta name="twitter:card" content="summary_large_image">')
  })

  test('declares exactly one og:image', () => {
    // Repeated og:image is a gallery, not a fallback list: Discord drew all
    // three side by side, each cropped to a sliver.
    const tags = socialMetaTags(card, 'https://example.com')
    const images = tags.filter(tag => tag.startsWith('<meta property="og:image" '))

    expect(images).toHaveLength(1)
    expect(images[0]).toBe('<meta property="og:image" content="https://example.com/social/og.jpg">')
    expect(tags.some(tag => tag.includes('og-square.jpg'))).toBe(false)
  })

  test('escapes the alt text', () => {
    expect(socialMetaTags(card, 'https://example.com').some(tag => tag.includes('&quot;loads&quot;'))).toBe(true)
  })

  test('does not double the slash between host and path', () => {
    expect(socialMetaTags(card, 'https://example.com/')).not.toContain('<meta property="og:image" content="https://example.com//social/og.jpg">')
  })
})

describe('generators without configuration', () => {
  test('produce nothing rather than failing', async () => {
    expect(await generateSocialCardSet({ social: { enabled: false } })).toEqual([])
    expect(await generateAppStoreScreenshotSet({ appStore: { enabled: false } })).toEqual({})
    expect(await generateAppIconSet({ appIcons: { enabled: false } })).toEqual({ icons: [], favicons: [] })
    expect(await generateImages({})).toEqual({ social: [], appStore: {}, appIcons: { icons: [], favicons: [] } })
  })

  test('skip the App Store set when no slides are declared', async () => {
    expect(await generateAppStoreScreenshotSet({ appStore: { enabled: true, displays: ['APP_IPHONE_67'] } })).toEqual({})
  })

  test('restrict a run to the requested generators', async () => {
    const result = await generateImages({ social: { enabled: false } }, { only: ['app-icons'] })
    expect(result.social).toEqual([])
  })
})

describe('app icons', () => {
  const source = resolve(import.meta.dir, 'fixtures/icon-source.png')

  beforeAll(async () => {
    // A flat square is enough: nothing here inspects a pixel, only which
    // files came out.
    await mkdir(dirname(source), { recursive: true })
    await writeFile(source, await encode(createImageData(512, 512, { fill: { r: 15, g: 109, b: 114 } }), 'png'))
  })

  afterAll(async () => {
    await rm(resolve(import.meta.dir, 'fixtures'), { recursive: true, force: true })
    await rm(resolve(import.meta.dir, 'output'), { recursive: true, force: true })
  })

  test('takes an explicit empty platform list as "none", not as "both"', async () => {
    // The check used to be on length, so a web project asking for no platform
    // icon sets got an iOS and a macOS asset catalog it had no use for.
    const faviconDir = resolve(import.meta.dir, 'output/none')
    const result = await generateAppIconSet({
      appIcons: { enabled: true, source, platforms: [], favicon: true, faviconDir },
    })

    expect(result.icons).toEqual([])
    expect(result.favicons.length).toBeGreaterThan(0)
  }, 30000)

  test('writes the manifest a project declared rather than a placeholder', async () => {
    const faviconDir = resolve(import.meta.dir, 'output/named')
    await generateAppIconSet({
      brand: 'Acme',
      appIcons: {
        enabled: true,
        source,
        platforms: [],
        favicon: true,
        faviconDir,
        manifest: { shortName: 'Acme', themeColor: '#0f6d72' },
      },
    })

    const manifest = await Bun.file(resolve(faviconDir, 'site.webmanifest')).json()

    // `name` falls back to the brand, which is the one word this config
    // already uses for the product.
    expect(manifest.name).toBe('Acme')
    expect(manifest.short_name).toBe('Acme')
    expect(manifest.theme_color).toBe('#0f6d72')
  }, 30000)

  test('writes no manifest when the project says so', async () => {
    const faviconDir = resolve(import.meta.dir, 'output/bare')
    await generateAppIconSet({
      appIcons: { enabled: true, source, platforms: [], favicon: true, faviconDir, manifest: false },
    })

    expect(await Bun.file(resolve(faviconDir, 'site.webmanifest')).exists()).toBe(false)
    expect(await Bun.file(resolve(faviconDir, 'favicon.ico')).exists()).toBe(true)
    expect(await Bun.file(resolve(faviconDir, 'favicon.svg')).exists()).toBe(true)
  }, 30000)

  test('resolves canonical app icons in priority order and skips .icns containers', async () => {
    const projectDir = resolve(import.meta.dir, 'output/canonical-priority')
    await mkdir(resolve(projectDir, 'resources/desktop'), { recursive: true })
    await mkdir(resolve(projectDir, 'resources/mobile'), { recursive: true })
    const desktopPng = resolve(projectDir, 'resources/desktop/icon.png')
    const desktopIcns = resolve(projectDir, 'resources/desktop/AppIcon.icns')
    const iosPng = resolve(projectDir, 'resources/mobile/ios-icon.png')
    await writeFile(desktopPng, await encode(createImageData(128, 128, { fill: { r: 24, g: 120, b: 220 } }), 'png'))
    await writeFile(desktopIcns, new Uint8Array([0x69, 0x63, 0x6E, 0x73]))
    await writeFile(iosPng, await encode(createImageData(128, 128, { fill: { r: 220, g: 50, b: 50 } }), 'png'))

    expect(resolveCanonicalAppIcon({
      desktop: { macos: { appName: 'App', bundleId: 'com.example.app', nativeScreens: ['Main'], icon: 'resources/desktop/AppIcon.icns' } },
      mobile: { ios: { appName: 'App', bundleId: 'com.example.app', appIcon: 'resources/mobile/ios-icon.png' } },
    }, projectDir)).toEqual({
      path: iosPng,
      relativePath: 'resources/mobile/ios-icon.png',
      origin: 'mobile.ios',
    })

    expect(resolveCanonicalAppIcon({}, projectDir)).toEqual({
      path: desktopPng,
      relativePath: 'resources/desktop/icon.png',
      origin: 'convention',
    })
  })

  test('syncs web favicons from canonical app icon and detects drift cleanly', async () => {
    const projectDir = resolve(import.meta.dir, 'output/favicon-sync')
    await mkdir(resolve(projectDir, 'resources/desktop'), { recursive: true })
    const canonicalPng = resolve(projectDir, 'resources/desktop/icon.png')
    await writeFile(canonicalPng, await encode(createImageData(256, 256, { fill: { r: 17, g: 76, b: 254 } }), 'png'))

    const synced = await syncWebFavicons({
      desktop: { macos: { appName: 'ProjectsHQ', bundleId: 'hq.projects.app', nativeScreens: ['Main'], icon: 'resources/desktop/icon.png' } },
      manifest: false,
    }, projectDir)

    expect(synced.source?.origin).toBe('desktop.macos')
    expect(synced.svgPath).toBe(resolve(projectDir, 'public/favicon.svg'))
    expect(await Bun.file(resolve(projectDir, 'public/favicon.ico')).exists()).toBe(true)
    expect(await Bun.file(resolve(projectDir, 'public/apple-touch-icon.png')).exists()).toBe(true)
    const svgText = await Bun.file(resolve(projectDir, 'public/favicon.svg')).text()
    expect(svgText).toContain('data-stacks-icon-sha256=')

    // Right after sync, drift validation passes with zero issues.
    const clean = await validateWebFavicons({
      desktop: { macos: { appName: 'ProjectsHQ', bundleId: 'hq.projects.app', nativeScreens: ['Main'], icon: 'resources/desktop/icon.png' } },
    }, projectDir)
    expect(clean.ok).toBe(true)
    expect(clean.issues).toEqual([])

    // Replacing public/favicon.svg with a hand-maintained SVG triggers unmanaged-svg drift.
    await writeFile(resolve(projectDir, 'public/favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><circle r="8"/></svg>')
    const unmanaged = await validateWebFavicons({
      desktop: { macos: { appName: 'ProjectsHQ', bundleId: 'hq.projects.app', nativeScreens: ['Main'], icon: 'resources/desktop/icon.png' } },
    }, projectDir)
    expect(unmanaged.ok).toBe(false)
    expect(unmanaged.issues.some(issue => issue.file === 'public/favicon.svg' && issue.reason === 'unmanaged-svg')).toBe(true)

    // Updating the canonical icon causes favicon.ico, apple-touch-icon.png, and favicon.svg to report stale.
    await syncWebFavicons({
      desktop: { macos: { appName: 'ProjectsHQ', bundleId: 'hq.projects.app', nativeScreens: ['Main'], icon: 'resources/desktop/icon.png' } },
      manifest: false,
    }, projectDir)
    await writeFile(canonicalPng, await encode(createImageData(256, 256, { fill: { r: 220, g: 38, b: 38 } }), 'png'))
    const drifted = await validateWebFavicons({
      desktop: { macos: { appName: 'ProjectsHQ', bundleId: 'hq.projects.app', nativeScreens: ['Main'], icon: 'resources/desktop/icon.png' } },
    }, projectDir)
    expect(drifted.ok).toBe(false)
    expect(drifted.issues.filter(issue => issue.reason === 'stale').map(issue => issue.file).sort()).toEqual([
      'public/apple-touch-icon.png',
      'public/favicon.ico',
      'public/favicon.svg',
    ])
  }, 30000)

  test('supports SVG canonical app icons and auto-falls back in generateAppIconSet', async () => {
    const projectDir = resolve(import.meta.dir, 'output/svg-canonical')
    await mkdir(resolve(projectDir, 'resources/desktop'), { recursive: true })
    const canonicalSvg = resolve(projectDir, 'resources/desktop/icon.svg')
    await writeFile(canonicalSvg, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#114cfe"/></svg>')

    const generated = await generateAppIconSet({
      appIcons: { enabled: true, platforms: [], favicon: true, manifest: false },
    }, projectDir, {
      desktop: { macos: { appName: 'App', bundleId: 'com.example.app', nativeScreens: ['Main'], icon: 'resources/desktop/icon.svg' } },
    })

    expect(generated.source).toBe(canonicalSvg)
    expect(generated.svgPath).toBe(resolve(projectDir, 'public/favicon.svg'))
    expect(generated.favicons.length).toBeGreaterThan(0)

    const valid = await validateWebFavicons({
      desktop: { macos: { appName: 'App', bundleId: 'com.example.app', nativeScreens: ['Main'], icon: 'resources/desktop/icon.svg' } },
    }, projectDir)
    expect(valid.ok).toBe(true)
    expect(valid.issues).toEqual([])
  }, 30000)
})

describe('font resolution', () => {
  test('explains what to do when the face is missing', () => {
    expect(() => resolveFontPath('fonts/Nope-Bold.ttf', '/tmp')).toThrow(/Font not found/)
    expect(() => resolveFontPath('fonts/Nope-Bold.ttf', '/tmp')).toThrow(/images\.fonts\.title/)
  })

  test('refuses to draw without a configured face', async () => {
    await expect(generateSocialCardSet({ social: { enabled: true } })).rejects.toThrow(/No font configured/)
  })

  test('does not demand a face until a generator is enabled', async () => {
    // A project that has not opted in should never fail an unrelated build
    // over a font it was never asked for.
    await expect(generateImages({ social: {} })).resolves.toBeDefined()
  })
})

/**
 * The request-time half of stacksjs/stacks#357.
 *
 * `generateSocialCardSet` covers pages a site can enumerate at build time. An
 * app with a page per entity cannot, so the card has to be drawn when somebody
 * asks for it - and drawn from the same `config/images.ts` the build-time set
 * uses, or it silently disagrees with the cards on disk in someone else's
 * timeline.
 */
describe('renderOnDemandSocialCard', () => {
  const root = resolve(import.meta.dir, '../../../../..')

  /**
   * A face that actually draws.
   *
   * This repository ships no TrueType face at all. It shipped one, `Monaco.ttf`,
   * which loaded without error and drew nothing - so these tests passed against
   * a blank 1200x630 card, which is how #2575 was found - and it was removed
   * rather than replaced, because a face that cannot draw sitting in
   * `resources/assets/fonts/` is a trap and choosing a licensed replacement is
   * not this test's call.
   *
   * So the drawing tests need a face from outside and say so, rather than
   * quietly asserting magic bytes against an empty image.
   */
  const drawableFont = process.env.STACKS_TEST_FONT
  const drawing = drawableFont ? test : test.skip

  const config = (extra: Partial<NonNullable<ImagesConfig['social']>> = {}): ImagesConfig => ({
    fonts: { title: drawableFont ?? 'unset' },
    social: { enabled: true, brand: 'Stacks', ...extra },
  })

  test('answers null rather than throwing when cards are not enabled', async () => {
    // An unconfigured app should be able to answer 404 from this, not 500.
    expect(await renderOnDemandSocialCard({ social: { enabled: false } }, { title: 'x' }, root)).toBeNull()
    expect(await renderOnDemandSocialCard({}, { title: 'x' }, root)).toBeNull()
  })

  /**
   * The contract worth testing is not "bytes came out" - a blank card passes
   * that, and one did while this test was being written. It is that the card
   * drawn at request time is *the same card* the build would have written for
   * the same inputs, because a card that quietly disagrees with the ones on
   * disk only reveals itself in someone else's timeline.
   *
   * Comparing against `generateSocialCardSet` also makes the assertion
   * independent of whether the font in the repository draws glyphs, which is
   * its own problem and not this function's.
   */
  drawing('draws byte-for-byte what the build-time set would have written', async () => {
    const page = {
      title: 'stacksjs/stacks',
      eyebrow: 'Repository',
      subtitle: 'The Modern Full-Stack Framework',
    }
    const outputDir = resolve(import.meta.dir, 'fixtures-on-demand')

    const [built] = await generateSocialCardSet(
      { ...config({ format: 'png', outputDir }), social: { ...config({ format: 'png', outputDir }).social!, pages: [{ path: '/', ...page }] } },
      root,
    )
    const rendered = await renderOnDemandSocialCard(config({ format: 'png' }), page, root)

    try {
      expect(rendered).not.toBeNull()
      expect(rendered!.width).toBe(1200)
      expect(rendered!.height).toBe(630)
      expect(rendered!.contentType).toBe('image/png')
      expect([...rendered!.bytes]).toEqual([...new Uint8Array(await Bun.file(built!.files.og!).arrayBuffer())])
    }
    finally {
      await rm(outputDir, { recursive: true, force: true })
    }
  }, 30000)

  drawing('produces a decodable image of the declared size', async () => {
    const card = await renderOnDemandSocialCard(config(), { title: 'stacksjs/stacks' }, root)

    // JPEG's SOI marker, and dimensions read back out of the encoded bytes
    // rather than taken from the options that asked for them.
    expect([...card!.bytes.subarray(0, 3)]).toEqual([0xFF, 0xD8, 0xFF])
    expect(await getMetadata(card!.bytes)).toMatchObject({ width: 1200, height: 630, format: 'jpeg' })
  }, 30000)

  drawing('takes the crop from the preset, not from the configured set', async () => {
    // `presets` names which FILES the set writes. A single card is one image,
    // so the size comes from the preset asked for here.
    const card = await renderOnDemandSocialCard(config({ presets: ['og'] }), { title: 'Square', preset: 'square' }, root)

    expect(card!.width).toBe(1200)
    expect(card!.height).toBe(1200)
  }, 30000)

  drawing('carries the configured format into the bytes and the content type', async () => {
    const card = await renderOnDemandSocialCard(config({ format: 'png' }), { title: 'PNG' }, root)

    expect(card!.contentType).toBe('image/png')
    expect([...card!.bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
  }, 30000)

  test('refuses to draw without a configured face, like the build-time set', async () => {
    await expect(renderOnDemandSocialCard({ social: { enabled: true } }, { title: 'x' }, root))
      .rejects.toThrow(/No font configured/)
  })

})

/**
 * The check that turns a silently blank card into a failure (#2575).
 *
 * Tested against constructed faces rather than a file. It used to use
 * `Monaco.ttf`, the only .ttf this repository shipped, which was a real
 * instance of exactly this - and which has since been removed, because a face
 * that cannot draw sitting in `resources/assets/fonts/` is the trap the issue
 * was about. Constructed faces are the better fixture anyway: the interesting
 * case is a precise combination of answers, and stating it is clearer than
 * shipping 53KB of binary that happens to produce it.
 */
describe('drawsGlyphs', () => {
  function face(overrides: Partial<Font>): Font {
    return {
      unitsPerEm: 2048,
      ascender: 1600,
      descender: -400,
      lineGap: 0,
      glyphCount: 100,
      glyphIdFor: () => 1,
      advanceWidth: () => 1000,
      outline: () => [[{ x: 0, y: 0, onCurve: true }, { x: 10, y: 10, onCurve: true }]],
      variable: false,
      ...overrides,
    } as Font
  }

  test('accepts a face that returns outlines', () => {
    expect(drawsGlyphs(face({}))).toBe(true)
  })

  /**
   * The case that shipped blank cards, and the reason this reaches the
   * outlines: every character maps to a glyph, so a cmap check passes.
   */
  test('refuses a face that maps every character and draws none of them', () => {
    expect(drawsGlyphs(face({ glyphCount: 6, outline: () => [] }))).toBe(false)
  })

  test('refuses a face whose contours are empty rather than absent', () => {
    // A contour list that exists but holds no points draws nothing either.
    expect(drawsGlyphs(face({ outline: () => [[], []] }))).toBe(false)
  })

  test('refuses a face that maps nothing', () => {
    expect(drawsGlyphs(face({ glyphIdFor: () => 0 }))).toBe(false)
  })

  test('accepts a face that draws only some of the sample', () => {
    // Coverage of your copy is not this check's question - "does it draw at
    // all" is. A face missing one character should not be refused.
    let call = 0
    expect(drawsGlyphs(face({ outline: () => (++call === 3 ? [[{ x: 0, y: 0, onCurve: true }]] : []) }))).toBe(true)
  })
})

describe('social card text sizes', () => {
  // A card drawn at 1200px is mostly seen at 300-500px, so a site that needs
  // it legible small sets the sizes. Before `text` existed the renderer's
  // fixed defaults were the only option.
  test('a page overrides the set key by key', () => {
    expect(textSizes({ titleSize: 136, eyebrowSize: 36, subtitleSize: 42 }, { titleSize: 100 }))
      .toEqual({ titleSize: 100, eyebrowSize: 36, subtitleSize: 42 })
  })

  test('says nothing when neither does, leaving the renderer its defaults', () => {
    expect(textSizes(undefined)).toEqual({ titleSize: undefined, eyebrowSize: undefined, subtitleSize: undefined })
  })
})

describe('the brand mark', () => {
  /** An opaque band inside a transparent canvas, like an exported logo with padding. */
  function padded(size: number, width: number, height: number) {
    const image = createImageData(size, size, { hasAlpha: true, fill: { r: 0, g: 0, b: 0, a: 0 } })
    const left = Math.floor((size - width) / 2)
    const top = Math.floor((size - height) / 2)
    for (let y = top; y < top + height; y++) {
      for (let x = left; x < left + width; x++)
        image.data[(y * size + x) * 4 + 3] = 255
    }
    return image
  }

  test('crops a transparent margin, so the visible shape fills the box the card sized', () => {
    // A macOS icon: the squircle is 824 of 1024 pixels.
    const trimmed = trimTransparentEdges(padded(1024, 824, 824))
    expect(trimmed.width).toBe(824)
    expect(trimmed.height).toBe(824)
  })

  test('keeps a wordmark its own proportions rather than squaring it', () => {
    const trimmed = trimTransparentEdges(padded(400, 300, 60))
    expect(trimmed.width / trimmed.height).toBe(5)
  })

  test('leaves a full-bleed or empty mark alone', () => {
    const full = padded(64, 64, 64)
    expect(trimTransparentEdges(full)).toBe(full)
    const empty = padded(64, 0, 0)
    expect(trimTransparentEdges(empty)).toBe(empty)
  })
})

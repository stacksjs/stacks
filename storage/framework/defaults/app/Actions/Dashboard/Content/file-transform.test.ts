import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StorageManager } from '@stacksjs/storage'
import { createImageData, encode } from 'ts-images'
import { DashboardFileError } from './file-manager'
import { createMemoryMetadataStore, variantsPathFor } from './file-metadata'
import { inspectDashboardMediaAsset, transformDashboardImage } from './file-transform'

let root = ''
let manager: StorageManager
let store = createMemoryMetadataStore()
let dispatched: Array<{ job: string, payload: Record<string, unknown> }> = []

const dispatch = async (job: string, payload: Record<string, unknown>): Promise<void> => {
  dispatched.push({ job, payload })
}

async function makePngBytes(width: number, height: number): Promise<Uint8Array> {
  const surface = createImageData(width, height)
  for (let i = 0; i < surface.data.length; i += 4) {
    surface.data[i] = 48
    surface.data[i + 1] = 112
    surface.data[i + 2] = 224
    surface.data[i + 3] = 255
  }
  return await encode(surface, 'png')
}

beforeEach(async () => {
  store = createMemoryMetadataStore()
  dispatched = []
  root = await mkdtemp(join(tmpdir(), 'stacks-mediahq-transform-'))
  await mkdir(join(root, 'public'), { recursive: true })
  await mkdir(join(root, 'private'), { recursive: true })
  manager = new StorageManager().init({
    default: 'public',
    disks: {
      public: {
        driver: 'local',
        root: join(root, 'public'),
        url: '/storage',
        visibility: 'public',
      },
      private: {
        driver: 'local',
        root: join(root, 'private'),
        visibility: 'private',
      },
    },
  })
})

afterEach(async () => {
  manager.reset()
  await rm(root, { force: true, recursive: true })
})

describe('MediaHQ image inspection and transform engine', () => {
  test('inspects raster dimensions, aspect ratio, dominant color, and generated derivatives', async () => {
    const disk = manager.disk('public')
    const png = await makePngBytes(32, 16)
    await disk.write('hero/banner.png', png)
    await disk.write(`${variantsPathFor('hero/banner.png')}/preview.png`, png)
    await disk.write(`${variantsPathFor('hero/banner.png')}/content-800.webp`, new Uint8Array([1, 2, 3, 4]))

    const inspected = await inspectDashboardMediaAsset({ disk: 'public', path: 'hero/banner.png' }, manager)
    expect(inspected.isRasterImage).toBe(true)
    expect(inspected.width).toBe(32)
    expect(inspected.height).toBe(16)
    expect(inspected.aspectRatio).toBe('2:1')
    expect(inspected.dominantColor).toMatch(/^#[0-9a-f]{6}$/)
    expect(inspected.variants.length).toBe(2)
    expect(inspected.variants[0]?.name).toBe('content-800.webp')
    expect(inspected.variants[0]?.url).toContain('.variants')
    expect(inspected.variants[1]?.name).toBe('preview.png')
  })

  test('returns clean non-raster inspection for text files and rejects missing or quarantine paths', async () => {
    const disk = manager.disk('public')
    await disk.write('docs/notes.txt', 'hello mediahq')

    const textInfo = await inspectDashboardMediaAsset({ disk: 'public', path: 'docs/notes.txt' }, manager)
    expect(textInfo.isRasterImage).toBe(false)
    expect(textInfo.width).toBeNull()
    expect(textInfo.height).toBeNull()
    expect(textInfo.dominantColor).toBeNull()

    await expect(inspectDashboardMediaAsset({ disk: 'public', path: 'missing.png' }, manager))
      .rejects.toMatchObject({ status: 404 })
    await expect(inspectDashboardMediaAsset({ disk: 'quarantine', path: 'evil.png' }, manager))
      .rejects.toMatchObject({ status: 403 })
  })

  test('transforms raster images non-destructively (resize, rotate, flip/flop, effect, format) and dispatches pipeline tasks', async () => {
    const disk = manager.disk('public')
    const png = await makePngBytes(40, 20)
    await disk.write('photos/hero.png', png)

    const result = await transformDashboardImage(
      {
        disk: 'public',
        path: 'photos/hero.png',
        width: 24,
        height: 12,
        fit: 'fill',
        rotate: 90,
        flip: true,
        flop: true,
        effect: 'grayscale',
        format: 'png',
        quality: 90,
      },
      manager,
      store,
      dispatch,
    )

    // 24x12 rotated 90 degrees becomes 12x24
    expect(result.width).toBe(12)
    expect(result.height).toBe(24)
    expect(result.format).toBe('png')
    expect(result.mimeType).toBe('image/png')
    expect(result.path).toBe('photos/hero-24x12-r90-flip-flop-grayscale.png')
    expect(result.url).toBe('/photos/hero-24x12-r90-flip-flop-grayscale.png')
    expect(await disk.fileExists('photos/hero.png')).toBe(true)
    expect(await disk.fileExists(result.path)).toBe(true)
    expect(dispatched.some(entry => entry.payload.path === result.path)).toBe(true)

    // Repeated auto-named transform allocates a unique -2 suffix instead of overwriting
    const second = await transformDashboardImage(
      {
        disk: 'public',
        path: 'photos/hero.png',
        width: 24,
        height: 12,
        fit: 'fill',
        rotate: 90,
        flip: true,
        flop: true,
        effect: 'grayscale',
        format: 'png',
      },
      manager,
      store,
      dispatch,
    )
    expect(second.path).toBe('photos/hero-24x12-r90-flip-flop-grayscale-2.png')
  })

  test('validates custom output names, refuses SVG payloads, and rejects invalid transform parameters', async () => {
    const disk = manager.disk('public')
    const png = await makePngBytes(16, 16)
    await disk.write('photos/card.png', png)
    await disk.write('photos/disguised.png', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')

    const custom = await transformDashboardImage(
      { disk: 'public', path: 'photos/card.png', width: 8, format: 'jpeg', quality: 80, outputName: 'card-thumb' },
      manager,
      store,
      dispatch,
    )
    expect(custom.path).toBe('photos/card-thumb.jpg')

    await expect(transformDashboardImage(
      { disk: 'public', path: 'photos/card.png', width: 8, format: 'jpeg', outputName: 'card-thumb.jpg' },
      manager,
      store,
      dispatch,
    )).rejects.toMatchObject({ status: 409 })

    await expect(transformDashboardImage(
      { disk: 'public', path: 'photos/disguised.png', width: 8, format: 'png' },
      manager,
      store,
      dispatch,
    )).rejects.toBeInstanceOf(DashboardFileError)

    await expect(transformDashboardImage(
      { disk: 'public', path: 'photos/card.png', width: 99999 },
      manager,
      store,
      dispatch,
    )).rejects.toMatchObject({ status: 422 })

    await expect(transformDashboardImage(
      { disk: 'public', path: 'photos/card.png', rotate: 45 },
      manager,
      store,
      dispatch,
    )).rejects.toMatchObject({ status: 422 })

    await expect(transformDashboardImage(
      { disk: 'public', path: '../escape.png', width: 8 },
      manager,
      store,
      dispatch,
    )).rejects.toMatchObject({ status: 422 })
  })
})

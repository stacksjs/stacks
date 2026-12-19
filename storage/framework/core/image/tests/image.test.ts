import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createImageData, encode } from 'ts-images'
import { image, negotiateImageVariant, resolveImageSource, signImageTransform, verifyImageTransform } from '../src'
const dirs: string[] = []
afterEach(async () => Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))))

describe('@stacksjs/image', () => {
  test('generates content-addressed variants without upscaling', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stacks-image-')); dirs.push(root)
    const input = createImageData(4, 2); input.data.fill(255); await writeFile(join(root, 'hero.png'), await encode(input, 'png'))
    const result = await image('hero.png', { root, outputDir: join(root, 'out') }).widths([2, 8]).formats(['webp', 'png']).generate()
    expect(result.variants.map(item => item.width)).toEqual([2, 2, 4, 4])
    expect(result.placeholder.length).toBeGreaterThan(10)
    expect((await readFile(result.variants[0].path)).length).toBeGreaterThan(0)
  })
  test('original(false) writes only the widths asked for', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stacks-image-original-')); dirs.push(root)
    const input = createImageData(8, 4); input.data.fill(255); await writeFile(join(root, 'wide.png'), await encode(input, 'png'))
    const result = await image('wide.png', { root, outputDir: join(root, 'out') }).widths([2, 4]).formats(['png']).original(false).generate()
    expect(result.variants.map(item => item.width)).toEqual([2, 4])
  })
  test('keys variants by the codec versions, so a codec fix re-encodes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stacks-image-codec-')); dirs.push(root)
    const input = createImageData(4, 4); input.data.fill(90); await writeFile(join(root, 'k.png'), await encode(input, 'png'))
    const [variant] = (await image('k.png', { root, outputDir: join(root, 'out') }).widths([4]).formats(['png']).original(false).generate()).variants
    // The key must not be the one the old scheme produced from source + options alone.
    const source = createHash('sha256').update(new Uint8Array(await readFile(join(root, 'k.png')))).digest('hex')
    const legacy = createHash('sha256').update(`${source}:4:auto:png:inside:center:82`).digest('hex')
    expect(variant!.cacheKey).not.toBe(legacy)
  })
  test('negotiates q-values, rejects traversal, and signs transforms', () => {
    const variants = [{ width: 800, height: 450, bytes: 10, format: 'avif' as const, mimeType: 'image/avif', path: '/a', url: '/a', cacheKey: 'a' }, { width: 800, height: 450, bytes: 12, format: 'jpeg' as const, mimeType: 'image/jpeg', path: '/b', url: '/b', cacheKey: 'b' }]
    expect(negotiateImageVariant(variants, 'image/jpeg;q=.5,image/avif;q=1')?.format).toBe('avif')
    expect(() => resolveImageSource('../private.jpg', '/srv/uploads')).toThrow(/inside/)
    const expires = Math.floor(Date.now() / 1000) + 60; const signature = signImageTransform('/hero', expires, 'secret')
    expect(verifyImageTransform('/hero', expires, signature, 'secret')).toBe(true)
  })
  test('applies presets and authorizes before source reads', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stacks-image-preset-')); dirs.push(root)
    const input = createImageData(8, 4); input.data.fill(200); await writeFile(join(root, 'avatar.png'), await encode(input, 'png'))
    const result = await image('avatar.png', { root, outputDir: join(root, 'out') }).preset('avatar').widths([2]).formats(['png']).generate()
    expect(result.variants).toHaveLength(1)
    expect(result.variants[0]).toMatchObject({ width: 2, height: 2 })
    await expect(image('missing.png', { root, authorize: () => false }).generate()).rejects.toThrow('not authorized')
  })
  test('publishes image variants through a storage adapter', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stacks-image-storage-')); dirs.push(root)
    const input = createImageData(4, 4); input.data.fill(150); await writeFile(join(root, 'image.png'), await encode(input, 'png'))
    const objects = new Map<string, Uint8Array>()
    const adapter = { fileExists: async (path: string) => objects.has(path), write: async (path: string, bytes: Uint8Array) => { objects.set(path, bytes); return { size: bytes.byteLength } }, stat: async (path: string) => ({ size: objects.get(path)!.byteLength }), publicUrl: async (path: string) => `https://media.example/${path}` }
    const result = await image('image.png', { root }).preset('avatar').widths([2]).formats(['webp']).storage(adapter).generate()
    expect(result.variants[0].path).toStartWith('media/images/')
    expect(result.variants[0].url).toStartWith('https://media.example/')
  })
})

test('repairs empty local and stored variants instead of publishing empty images', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stacks-image-repair-'))
  dirs.push(root)
  await writeFile(join(root, 'source.png'), await encode(createImageData(4, 4), 'png'))
  const builder = image('source.png', { root }).formats(['png'])
  const [local] = (await builder.generate()).variants
  await writeFile(local!.path, new Uint8Array())
  const [repaired] = (await builder.generate()).variants
  expect(repaired!.bytes).toBe(local!.bytes)
  expect((await readFile(local!.path)).length).toBeGreaterThan(0)

  const stored = await builder.storage({
    fileExists: async () => true,
    stat: async () => ({ size: 0 }),
    write: async (path, bytes) => ({ size: bytes.byteLength }),
    publicUrl: async path => `/${path}`,
  }).generate()
  expect(stored.variants[0]!.bytes).toBe(local!.bytes)
})

test('rejects a partial storage write before returning a variant URL', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stacks-image-partial-'))
  dirs.push(root)
  await writeFile(join(root, 'source.png'), await encode(createImageData(4, 4), 'png'))
  let stored: Uint8Array | undefined
  let writes = 0
  const builder = image('source.png', { root }).formats(['png']).storage({
    fileExists: async () => stored !== undefined,
    stat: async () => ({ size: stored!.byteLength }),
    write: async (path, bytes) => {
      stored = ++writes === 1 ? bytes.slice(0, 1) : bytes
      return { size: stored.byteLength }
    },
    publicUrl: async path => `/${path}`,
  })
  await expect(builder.generate()).rejects.toThrow(/incomplete/i)
  const [repaired] = (await builder.generate()).variants
  expect(repaired!.bytes).toBeGreaterThan(1)
  expect(repaired!.bytes).toBe(stored!.byteLength)
  await builder.generate()
  expect(writes).toBe(2)
})

test('uses specific image preferences before wildcard weights', () => {
  const variants = [
    { width: 800, height: 450, bytes: 10, format: 'avif', mimeType: 'image/avif', path: '/a', url: '/a', cacheKey: 'a' },
    { width: 800, height: 450, bytes: 12, format: 'jpeg', mimeType: 'image/jpeg', path: '/b', url: '/b', cacheKey: 'b' },
  ] as const
  expect(negotiateImageVariant(variants, 'image/avif;q=0, image/*')?.format).toBe('jpeg')
  expect(negotiateImageVariant(variants, 'image/*;q=0, */*')).toBeUndefined()
})

test('chooses the closest usable image width when formats differ by size', () => {
  const jpeg = { width: 400, height: 225, bytes: 12, format: 'jpeg', mimeType: 'image/jpeg', path: '/a', url: '/a', cacheKey: 'a' } as const
  const large = { ...jpeg, width: 1200, height: 675, path: '/b', url: '/b', cacheKey: 'b' }
  const avif = { ...jpeg, width: 800, height: 450, format: 'avif', mimeType: 'image/avif' } as const
  expect(negotiateImageVariant([jpeg, avif, large], 'image/jpeg', 700)).toBe(large)
  expect(negotiateImageVariant([jpeg, avif], 'image/jpeg')).toBe(jpeg)
})

import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildPhotoAiPrompt,
  generateAvatar,
  generateTeamAvatars,
  getPhotoAiPreset,
  listPhotoAiPresets,
  PHOTO_AI_PRESETS,
  resolvePhotoStyle,
  sanitizeAvatarSlug,
} from '../src/photo-ai'
import type { PhotoSubject } from '../src/photo-ai'

const tempDirs: string[] = []

function makeTempDir(prefix = 'stacks-photo-ai-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

// Minimal valid 1x1 PNG bytes.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

describe('Photo AI (#847)', () => {
  test('exposes curated style presets and validates custom style profiles', () => {
    const presets = listPhotoAiPresets()
    expect(presets.length).toBe(6)
    expect(getPhotoAiPreset('corporate-headshot')).toEqual(PHOTO_AI_PRESETS['corporate-headshot'])
    expect(() => resolvePhotoStyle('nonexistent' as never)).toThrow('Unknown Photo AI style preset')

    const custom = resolvePhotoStyle({
      name: 'brand-studio',
      lighting: 'soft key light',
      background: 'warm linen backdrop',
      framing: 'shoulders up',
      palette: 'warm editorial tones',
    })
    expect(custom.name).toBe('brand-studio')
    expect(() => resolvePhotoStyle({ name: '', lighting: 'a', background: 'b', framing: 'c', palette: 'd' })).toThrow('non-empty name')
  })

  test('builds uniform deterministic prompts with shared style and brand hex alignment', () => {
    const alice: PhotoSubject = { id: 'alice', name: 'Alice', description: 'short dark hair, round glasses', role: 'Engineering Lead' }
    const bob: PhotoSubject = { id: 'bob', name: 'Bob', description: 'curly brown hair, beard', role: 'Design Lead' }

    const promptA = buildPhotoAiPrompt(alice, 'corporate-headshot', { brand: { backgroundHex: '#F4F5F7', accentHex: '#2563EB' } })
    const promptB = buildPhotoAiPrompt(bob, 'corporate-headshot', { brand: { backgroundHex: '#F4F5F7', accentHex: '#2563EB' } })

    expect(promptA).toContain('Lighting: soft balanced three-point studio key light')
    expect(promptB).toContain('Lighting: soft balanced three-point studio key light')
    expect(promptA).toContain('#F4F5F7')
    expect(promptB).toContain('#F4F5F7')
    expect(promptA).toContain('short dark hair, round glasses')
    expect(promptB).toContain('curly brown hair, beard')
    expect(promptA).not.toContain('Alice')

    expect(() => buildPhotoAiPrompt(alice, 'corporate-headshot', { brand: { backgroundHex: 'not-a-hex' } })).toThrow('Invalid brand backgroundHex')
    expect(sanitizeAvatarSlug('Alice Smith (CTO)')).toBe('alice-smith-cto')
    expect(() => sanitizeAvatarSlug('...')).toThrow('Invalid avatar subject identifier')
  })

  test('generateAvatar supports text-to-image and saves deterministic PNGs with SHA-256', async () => {
    const outDir = makeTempDir()
    const captured: string[] = []

    const result = await generateAvatar(
      { id: 'chris', name: 'Chris', description: 'athletic build, short hair, friendly smile' },
      {
        style: 'startup-casual',
        outputDir: outDir,
        runners: {
          generateImage: async (prompt) => {
            captured.push(prompt)
            return {
              provider: 'openai',
              model: 'gpt-image-1.5',
              images: [{ b64_json: TINY_PNG.toString('base64'), revisedPrompt: 'revised' }],
            }
          },
        },
      },
    )

    expect(captured.length).toBe(1)
    expect(result.mode).toBe('text-to-image')
    expect(result.style).toBe('startup-casual')
    expect(result.images.length).toBe(1)
    expect(result.images[0]?.filePath).toBe(join(outDir, 'chris.png'))
    expect(result.images[0]?.sha256).toBe(createHash('sha256').update(TINY_PNG).digest('hex'))
    expect(existsSync(join(outDir, 'chris.png'))).toBe(true)
    expect(readFileSync(join(outDir, 'chris.png')).equals(TINY_PNG)).toBe(true)
  })

  test('generateAvatar edits reference photos from contained fileRoots and supports vision trait extraction', async () => {
    const root = makeTempDir('stacks-photo-refs-')
    const outDir = makeTempDir('stacks-photo-out-')
    const refPath = join(root, 'founder.png')
    writeFileSync(refPath, TINY_PNG)

    let editedBlobSize = 0
    let editedPrompt = ''
    let analyzedCount = 0

    const result = await generateAvatar(
      {
        id: 'founder',
        reference: { type: 'file', path: refPath },
      },
      {
        style: 'editorial-studio',
        fileRoots: [root],
        extractSubjectTraits: true,
        outputDir: outDir,
        runners: {
          analyzeImage: async () => {
            analyzedCount++
            return {
              content: 'Short wavy hair, rectangular glasses, warm studio posture.',
              model: 'claude-sonnet',
              provider: 'anthropic',
            }
          },
          editImage: async (blob, prompt) => {
            editedBlobSize = blob.size
            editedPrompt = prompt
            return {
              provider: 'openai',
              model: 'gpt-image-1.5',
              images: [{ b64_json: TINY_PNG.toString('base64') }],
            }
          },
        },
      },
    )

    expect(analyzedCount).toBe(1)
    expect(editedBlobSize).toBe(TINY_PNG.byteLength)
    expect(result.mode).toBe('edit-reference')
    expect(result.extractedTraits).toBe('Short wavy hair, rectangular glasses, warm studio posture.')
    expect(editedPrompt).toContain('preserving the subject\'s exact facial structure')
    expect(editedPrompt).toContain('Reference traits: Short wavy hair, rectangular glasses')
  })

  test('refuses reference image paths outside allowed fileRoots', async () => {
    const allowedRoot = makeTempDir('stacks-photo-allowed-')
    const outsideDir = makeTempDir('stacks-photo-outside-')
    const secretRef = join(outsideDir, 'outside.png')
    writeFileSync(secretRef, TINY_PNG)

    await expect(generateAvatar(
      { id: 'escape', reference: { type: 'file', path: secretRef } },
      {
        fileRoots: [allowedRoot],
        runners: {
          editImage: async () => ({ provider: 'openai', model: 'gpt-image-1.5', images: [] }),
        },
      },
    )).rejects.toThrow('outside allowed file roots')
  })

  test('generateTeamAvatars generates uniform portraits with bounded concurrency, partial-failure isolation, and atomic manifest', async () => {
    const outDir = makeTempDir('stacks-team-out-')
    const manifestPath = join(outDir, 'team-manifest.json')

    let active = 0
    let maxObservedConcurrency = 0

    const members: PhotoSubject[] = [
      { id: 'member-1', name: 'Ava', description: 'straight hair, blazer' },
      { id: 'member-2', name: 'Ben', description: 'short beard, crewneck' },
      { id: 'member-3', name: 'Cara', description: 'glasses, cardigan' },
      { id: 'member-4', name: 'Dan', description: 'curly hair, shirt' },
    ]

    const { results, manifest } = await generateTeamAvatars(members, {
      style: 'minimalist-monochrome',
      concurrency: 2,
      outputDir: outDir,
      manifestPath,
      runners: {
        generateImage: async (prompt) => {
          active++
          maxObservedConcurrency = Math.max(maxObservedConcurrency, active)
          await Bun.sleep(15)
          active--
          if (prompt.includes('short beard'))
            throw new Error('upstream rate limit')

          return {
            provider: 'openai',
            model: 'gpt-image-1.5',
            images: [{ b64_json: TINY_PNG.toString('base64') }],
          }
        },
      },
    })

    expect(maxObservedConcurrency).toBeLessThanOrEqual(2)
    expect(results.length).toBe(3)
    expect(manifest.total).toBe(4)
    expect(manifest.succeeded).toBe(3)
    expect(manifest.failed).toBe(1)
    expect(manifest.cancelled).toBe(0)
    expect(manifest.items[1]?.status).toBe('failed')
    expect(manifest.items[1]?.error).toContain('upstream rate limit')

    const onDisk = JSON.parse(readFileSync(manifestPath, 'utf8')) as { total: number, succeeded: number, failed: number }
    expect(onDisk.total).toBe(4)
    expect(onDisk.succeeded).toBe(3)
    expect(onDisk.failed).toBe(1)
  })

  test('generateTeamAvatars rejects duplicate slugs and honors AbortSignal cancellation', async () => {
    await expect(generateTeamAvatars(
      [
        { id: 'Alice Smith', description: 'one' },
        { id: 'alice-smith', description: 'two' },
      ],
      {
        runners: {
          generateImage: async () => ({ provider: 'openai', model: 'gpt-image-1.5', images: [] }),
        },
      },
    )).rejects.toThrow('Duplicate team member avatar slug')

    const controller = new AbortController()
    const { manifest } = await generateTeamAvatars(
      [
        { id: 'first', description: 'one' },
        { id: 'second', description: 'two' },
        { id: 'third', description: 'three' },
      ],
      {
        concurrency: 1,
        signal: controller.signal,
        runners: {
          generateImage: async () => {
            controller.abort()
            return {
              provider: 'openai',
              model: 'gpt-image-1.5',
              images: [{ b64_json: TINY_PNG.toString('base64') }],
            }
          },
        },
      },
    )

    expect(manifest.succeeded).toBe(0)
    expect(manifest.cancelled).toBe(3)
  })
})

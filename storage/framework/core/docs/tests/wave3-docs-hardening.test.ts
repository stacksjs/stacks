import type { StyleGuideConfig } from '../src/style-guide'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateStyleGuide } from '../src/style-guide'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

describe('Wave 3 docs style-guide hardening (#222)', () => {
  test('sanitizes CSS token/accent values and rewrites .woff/.woff2 font URLs in a single pass', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stacks-w3-sg-'))
    roots.push(root)
    await mkdir(join(root, 'resources/components'), { recursive: true })
    await mkdir(join(root, 'docs/style-guide'), { recursive: true })
    await mkdir(join(root, 'public/img'), { recursive: true })

    await writeFile(join(root, 'public/img/brand.png'), 'png-bytes')
    await writeFile(join(root, 'public/img/brand.png2'), 'png2-bytes')
    await writeFile(join(root, 'resources/components/Pill.stx'), '<span class="pill">Hi</span>')
    await writeFile(join(root, 'resources/components/Pill.story.stx'), `<Story title="Pill" group="UI" component="app/Pill">
  <Variant title="Default"><Pill /></Variant>
</Story>`)

    const config: StyleGuideConfig = {
      brand: {
        name: 'Safe Brand',
        accent: '#2457e8',
        font: `Inter; } body { background: url(https://evil.test/x); } /*`,
        background: '#ffffff; @import url(https://evil.test/y)',
      },
      sources: [{ id: 'app', directory: 'resources/components' }],
      styles: {
        utilities: false,
        css: `.a{background:url('/img/brand.png2')}.b{background:url('/img/brand.png')}`,
      },
      tokens: {
        Colors: [{ name: 'accent', value: '#2457e8' }],
      },
      output: { publicUrl: '/docs/style-guide/generated' },
    }

    await generateStyleGuide(config, { root })

    const manifest = JSON.parse(await readFile(join(root, 'docs/style-guide/generated/manifest.json'), 'utf8'))
    const previewPath = Object.keys(manifest.files).find(p => p.endsWith('-default-default.html'))!
    const preview = await readFile(join(root, previewPath), 'utf8')
    const componentsCss = await readFile(join(root, 'docs/public/style-guide/generated/components.css'), 'utf8')

    // CSS injection payloads are stripped from brand.font and brand.background
    expect(preview).not.toContain('url(https://evil.test')
    expect(preview).not.toContain('@import')
    expect(preview).not.toContain('body{background')
    // Single-pass rewrite keeps /img/brand.png2 distinct from /img/brand.png
    expect(componentsCss).toContain('.png2')
    expect(componentsCss).toContain('.png')
    expect(componentsCss).not.toContain('.png22')
    expect(componentsCss).not.toContain('assets/img-brand.png2')
  })
})

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '../..')
const kitPath = join(root, 'docs/marketing/product-hunt.md')

describe('Product Hunt launch kit (#249)', () => {
  const markdown = readFileSync(kitPath, 'utf8')

  test('includes all required launch sections and no em-dashes', () => {
    for (const heading of ['## Listing', '## Maker comment', '## Gallery plan', '## Launch checks', '## Links'])
      expect(markdown).toContain(heading)

    expect(markdown).not.toContain('\u2014')
    expect(markdown).not.toContain('\u2013')
  })

  test('satisfies Product Hunt field length and topic limits', () => {
    const name = markdown.match(/\*\*Name:\*\*\s*(.+)/)?.[1]?.trim() ?? ''
    const tagline = markdown.match(/\*\*Tagline:\*\*\s*(.+)/)?.[1]?.trim() ?? ''
    const topics = (markdown.match(/\*\*Topics:\*\*\s*(.+)/)?.[1] ?? '')
      .split(',')
      .map(t => t.trim())
      .filter(Boolean)
    const description = markdown.match(/\*\*Description:\*\*\s*\n+([^\n]+)/)?.[1]?.trim() ?? ''

    expect(name.length).toBeGreaterThan(0)
    expect(name.length).toBeLessThanOrEqual(40)
    expect(tagline.length).toBeGreaterThan(0)
    expect(tagline.length).toBeLessThanOrEqual(60)
    expect(topics.length).toBeGreaterThanOrEqual(1)
    expect(topics.length).toBeLessThanOrEqual(3)
    expect(description.length).toBeGreaterThan(0)
    expect(description.length).toBeLessThanOrEqual(260)
  })

  test('uses current tooling names, commands, gallery specs, and checklist items', () => {
    expect(markdown).toContain('ts-css')
    expect(markdown).toContain('panx buddy new')
    expect(markdown).not.toContain('Crosswind')
    expect(markdown).not.toContain('examples/stackblitz')

    const galleryItems = markdown.match(/^\d+\.\s+.+$/gm) ?? []
    expect(galleryItems.length).toBeGreaterThanOrEqual(5)

    const checklistItems = markdown.match(/^- \[ \]\s+.+$/gm) ?? []
    expect(checklistItems.length).toBeGreaterThanOrEqual(6)
  })
})

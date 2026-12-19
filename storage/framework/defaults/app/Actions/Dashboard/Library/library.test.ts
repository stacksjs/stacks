import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspacePackageRows, workspacePackageRowsAsync } from './library-source'
import {
  compilePageBuilderToStx,
  deleteProjectViewDocument,
  normalizeBuilderDocument,
  readProjectViewFile,
  saveProjectViewDocument,
  scanProjectResources,
} from './page-builder'

let root: string
let views: string
const draft = normalizeBuilderDocument({ viewPath: 'catalog.stx' })

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'stacks-library-'))
  views = join(root, 'resources/views')
  mkdirSync(views, { recursive: true })
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

test('a hand-written template quoting a builder example remains read-only', () => {
  const source = '<p>Example</p>\n' + compilePageBuilderToStx(draft)
  const file = join(views, draft.viewPath)
  writeFileSync(file, source)
  expect(scanProjectResources(root).views[0]?.managed).toBe(false)
  expect(readProjectViewFile(root, draft.viewPath)).toMatchObject({ managed: false })
  expect(saveProjectViewDocument(root, draft)).toMatchObject({ status: 409 })
  expect(deleteProjectViewDocument(root, draft.viewPath)).toMatchObject({ status: 403 })
  expect(readFileSync(file, 'utf8')).toBe(source)
})

test('corrupt and unsupported metadata cannot turn a view into a disposable starter page', () => {
  for (const meta of [null, {}, { ...draft, version: 2 }, { ...draft, blocks: [{ type: 'new-widget' }] }]) {
    writeFileSync(join(views, draft.viewPath), `{{-- @stacks-page-builder ${JSON.stringify(meta)} --}}\n<main>Keep</main>`)
    expect(scanProjectResources(root).views[0]?.managed).toBe(false)
    expect(deleteProjectViewDocument(root, draft.viewPath)).toMatchObject({ status: 403 })
  }
})

test('save rejects unrepresentable edits instead of silently dropping sections', () => {
  saveProjectViewDocument(root, draft)
  const file = join(views, draft.viewPath)
  const original = readFileSync(file, 'utf8')
  const blocks = Array.from({ length: 41 }, (_, i) => ({ ...draft.blocks[0]!, id: `item_${i}` }))
  for (const edited of [{ ...draft, blocks }, { ...draft, blocks: [] }, { ...draft, blocks: [{ type: 'unknown' }] }]) {
    expect(saveProjectViewDocument(root, edited)).toMatchObject({ status: 422 })
    expect(readFileSync(file, 'utf8')).toBe(original)
  }
})

test('only affirmative confirmation allows replacement of a handwritten view', () => {
  const file = join(views, draft.viewPath)
  writeFileSync(file, 'Handwritten')
  expect(saveProjectViewDocument(root, draft, { overwrite: 'false' })).toMatchObject({ status: 409 })
  expect(readFileSync(file, 'utf8')).toBe('Handwritten')
  expect(saveProjectViewDocument(root, draft, { overwrite: true })).toHaveProperty('savedPath')
})

test('editing a renamed view writes to the current path and leaves the original alone', () => {
  saveProjectViewDocument(root, draft)
  renameSync(join(views, draft.viewPath), join(views, 'renamed.stx'))
  saveProjectViewDocument(root, { ...draft, title: 'Original' })
  const loaded = readProjectViewFile(root, 'renamed')
  if ('error' in loaded || !loaded.document)
    throw new Error('Expected to reload a managed page')
  expect(saveProjectViewDocument(root, { ...loaded.document, title: 'Changed' })).toMatchObject({ viewPath: 'renamed.stx' })
  expect(readProjectViewFile(root, draft.viewPath)).toMatchObject({ document: { title: 'Original' } })
})

test('saved hero and split sections only render usable images and preserve URL escaping', () => {
  const doc = normalizeBuilderDocument({
    blocks: [
      { type: 'hero', props: { imageUrl: '#pricing' } },
      { type: 'content-split', props: { imageUrl: 'mailto:studio@example.test' } },
      { type: 'hero', props: { imageUrl: 'unfinished' } },
      { type: 'content-split', props: { imageUrl: '/preview.jpg?w=80&h=50' } },
    ],
  })
  const markup = compilePageBuilderToStx(doc)
  expect(markup.match(/<img src="[^"]*"/g)).toEqual(['<img src="/preview.jpg?w=80&amp;h=50"'])
})

test('duplicate block identifiers stay individually editable after repeated saves', () => {
  const blocks = ['same', 'same', 'blk_hero_2'].map(id => ({ id, type: 'hero', props: { heading: id } }))
  const doc = normalizeBuilderDocument({ blocks })
  const ids = doc.blocks.map(block => block.id)
  expect(new Set(ids).size).toBe(3)
  expect(ids[2]).toBe('blk_hero_2')
  expect(normalizeBuilderDocument(doc)).toEqual(doc)
})

test('ineligible files cannot exhaust the page list before editable views are scanned', () => {
  const reserved = join(views, 'dashboard')
  mkdirSync(reserved)
  for (let i = 0; i < 250; i++)
    writeFileSync(join(reserved, `widget-${i}.stx`), '')
  writeFileSync(join(views, 'post.[id].stx'), '')
  saveProjectViewDocument(root, { ...draft, viewPath: 'shop/index.stx' })
  expect(scanProjectResources(root).views.map(entry => entry.viewPath)).toEqual(['shop/index.stx'])
})

function writeWorkspace(fields: Record<string, unknown>): void {
  mkdirSync(join(root, 'packages/ui'), { recursive: true })
  writeFileSync(join(root, 'bun.lock'), JSON.stringify({ workspaces: { 'packages/ui': {} } }))
  writeFileSync(join(root, 'packages/ui/package.json'), JSON.stringify({ name: 'ui', ...fields }))
}

test('package counts include optional runtime dependencies once without development tools', async () => {
  writeWorkspace({
    dependencies: { widget: '1' },
    optionalDependencies: { widget: '2', icon: '1' },
    peerDependencies: { framework: '3' },
    devDependencies: { inspector: '1' },
  })
  expect(workspacePackageRows(root)[0]?.dependencyCount).toBe(3)
  expect((await workspacePackageRowsAsync(root))[0]?.dependencyCount).toBe(3)
})

test('package list consumers can edit their snapshot without corrupting later requests', async () => {
  writeWorkspace({ version: '1.0.0' })
  const rows = await workspacePackageRowsAsync(root)
  rows[0]!.name = 'edited'
  const next = await workspacePackageRowsAsync(root)
  expect(next[0]?.name).toBe('ui')
  next.pop()
  expect(await workspacePackageRowsAsync(root)).toHaveLength(1)
})

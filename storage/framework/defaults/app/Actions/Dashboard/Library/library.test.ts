import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

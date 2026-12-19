import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodebaseClient, createCodebaseClient, inspectCodebase } from '../src/index'

const tempDirs: string[] = []

function makeTempDir(prefix = 'stacks-codebase-deep-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('@stacksjs/codebase deep edge cases', () => {
  test('handles symlink cycles without infinite recursion', () => {
    const root = makeTempDir()
    mkdirSync(join(root, 'app/Models/nested'), { recursive: true })
    writeFileSync(join(root, 'app/Models/User.ts'), 'export const User = 1\n')
    symlinkSync(join(root, 'app/Models'), join(root, 'app/Models/nested/loop'))
    symlinkSync(join(root, 'does-not-exist'), join(root, 'app/Models/broken-link'))

    const summary = inspectCodebase(root)
    expect(summary.models.map(m => m.name)).toEqual(['User'])
    expect(summary.totals.files).toBe(1)
  })

  test('handles malformed, non-object, non-string-name, and directory package.json entries safely', () => {
    const root = makeTempDir()
    mkdirSync(join(root, 'packages/bad-json'), { recursive: true })
    mkdirSync(join(root, 'packages/null-json'), { recursive: true })
    mkdirSync(join(root, 'packages/array-json'), { recursive: true })
    mkdirSync(join(root, 'packages/numeric-name'), { recursive: true })
    mkdirSync(join(root, 'packages/dir-pkgjson/package.json'), { recursive: true })
    mkdirSync(join(root, 'packages/valid-pkg'), { recursive: true })

    writeFileSync(join(root, 'packages/bad-json/package.json'), '{ invalid json')
    writeFileSync(join(root, 'packages/null-json/package.json'), 'null')
    writeFileSync(join(root, 'packages/array-json/package.json'), '[]')
    writeFileSync(join(root, 'packages/numeric-name/package.json'), JSON.stringify({ name: 12345, version: 99 }))
    writeFileSync(join(root, 'packages/valid-pkg/package.json'), JSON.stringify({ name: '@test/valid', version: '1.2.3', scripts: { build: 'bun build' } }))

    const summary = inspectCodebase(root)
    expect(summary.packages).toEqual([
      { name: '@test/valid', version: '1.2.3', path: 'packages/valid-pkg', hasBuildScript: true },
      { name: 'numeric-name', path: 'packages/numeric-name', hasBuildScript: false },
    ])
  })

  test('handles nonexistent rootDir and completely empty directory cleanly', () => {
    const missing = join(tmpdir(), `stacks-nonexistent-${Date.now()}-${Math.random()}`)
    const missingSummary = inspectCodebase(missing)
    expect(missingSummary.packages).toEqual([])
    expect(missingSummary.models).toEqual([])
    expect(missingSummary.totals).toEqual({ files: 0, lines: 0, bytes: 0, byExtension: {} })

    const empty = makeTempDir()
    const emptySummary = inspectCodebase(empty)
    expect(emptySummary.totals).toEqual({ files: 0, lines: 0, bytes: 0, byExtension: {} })
  })

  test('counts empty files as 0 lines/bytes, handles CRLF and multi-byte UTF-8 accurately', () => {
    const root = makeTempDir()
    mkdirSync(join(root, 'app/Models'), { recursive: true })
    writeFileSync(join(root, 'app/Models/Empty.ts'), '')
    writeFileSync(join(root, 'app/Models/Unicode.ts'), 'const emoji = "🚀🔥"\r\nconst jp = "日本語"')
    writeFileSync(join(root, 'app/Models/index.ts'), 'export * from "./Unicode"\n')
    writeFileSync(join(root, 'app/Models/.hidden.ts'), 'export const hidden = true\n')

    const summary = inspectCodebase(root)
    // index.ts and .hidden.ts are excluded from models category
    expect(summary.models.map(m => m.name)).toEqual(['Empty', 'Unicode'])

    const emptyEntry = summary.models.find(m => m.name === 'Empty')!
    expect(emptyEntry.lines).toBe(0)
    expect(emptyEntry.bytes).toBe(0)

    const unicodeEntry = summary.models.find(m => m.name === 'Unicode')!
    expect(unicodeEntry.lines).toBe(2)
    expect(unicodeEntry.bytes).toBe(Buffer.byteLength('const emoji = "🚀🔥"\r\nconst jp = "日本語"', 'utf8'))
    expect(unicodeEntry.bytes).toBeGreaterThan('const emoji = "🚀🔥"\r\nconst jp = "日本語"'.length)
  })

  test('respects custom ignoreDirs and sourceExtensions including prototype-like extension names', () => {
    const root = makeTempDir()
    mkdirSync(join(root, 'custom-skip'), { recursive: true })
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'custom-skip/a.custom'), 'skip me\n')
    writeFileSync(join(root, 'src/keep.custom'), 'line1\nline2')
    writeFileSync(join(root, 'src/proto.toString'), 'proto test')

    const client = createCodebaseClient(root, {
      ignoreDirs: ['custom-skip'],
      sourceExtensions: ['.custom', '.toString'],
    })
    expect(client).toBeInstanceOf(CodebaseClient)

    const summary = client.getSummary()
    expect(summary.totals.files).toBe(2)
    expect(summary.totals.byExtension['.custom']?.files).toBe(1)
    expect(summary.totals.byExtension['.toString']?.files).toBe(1)
  })
})

test('inspection stays within the selected project even for linked app or package paths', () => {
  const root = makeTempDir()
  const outside = makeTempDir()
  mkdirSync(join(outside, 'Models'))
  writeFileSync(join(outside, 'Models/Remote.ts'), 'export default {}')
  writeFileSync(join(outside, 'package.json'), '{"name":"remote"}')
  mkdirSync(join(root, 'packages/local'), { recursive: true })
  symlinkSync(outside, join(root, 'app'))
  symlinkSync(outside, join(root, 'packages/remote'))
  symlinkSync(join(outside, 'package.json'), join(root, 'packages/local/package.json'))
  symlinkSync(join(outside, 'Models/Remote.ts'), join(root, 'remote.ts'))
  writeFileSync(join(root, 'local.ts'), 'export {}')

  const summary = inspectCodebase(root)
  expect(summary.models).toEqual([])
  expect(summary.packages).toEqual([])
  expect(summary.totals.files).toBe(1)
})

test('ignoreDirs skips category roots and package directories but never filters files', () => {
  const root = makeTempDir()
  mkdirSync(join(root, 'app/Models'), { recursive: true })
  mkdirSync(join(root, 'packages/archive'), { recursive: true })
  writeFileSync(join(root, 'app/Models/User.ts'), 'export {}')
  writeFileSync(join(root, 'packages/archive/package.json'), '{}')
  writeFileSync(join(root, 'live.ts'), 'export {}')

  const summary = inspectCodebase(root, { ignoreDirs: ['app', 'archive', 'live.ts'] })
  expect(summary.models).toEqual([])
  expect(summary.packages).toEqual([])
  expect(summary.totals.files).toBe(1)
})

test('statistics count physical lines and on-disk bytes even for non-UTF8 content', () => {
  const root = makeTempDir()
  mkdirSync(join(root, 'routes'))
  writeFileSync(join(root, 'routes/api.ts'), 'first\r\nsecond\n')
  writeFileSync(join(root, 'other.js'), Buffer.from([0xff, 13, 65]))
  const summary = inspectCodebase(root)
  expect(summary.routes[0]?.lines).toBe(2)
  expect(summary.totals.byExtension['.js']).toEqual({ files: 1, lines: 2, bytes: 3 })
  expect(summary.totals.lines).toBe(4)
})

test('module tests in ESM and CommonJS are included in both inventory and totals', () => {
  const root = makeTempDir()
  mkdirSync(join(root, 'tests'))
  for (const name of ['app.test.mts', 'app.test.cts', 'app.spec.cjs'])
    writeFileSync(join(root, 'tests', name), 'export {}')
  const summary = inspectCodebase(root)
  expect(summary.tests).toHaveLength(3)
  expect(summary.totals.files).toBe(3)
})

test('whitespace metadata falls back to the package directory and no build command', () => {
  const root = makeTempDir()
  mkdirSync(join(root, 'packages/widgets'), { recursive: true })
  writeFileSync(join(root, 'packages/widgets/package.json'), JSON.stringify({
    name: '  ', version: ' ', scripts: { build: '\t' },
  }))
  expect(inspectCodebase(root).packages).toEqual([
    { name: 'widgets', path: 'packages/widgets', hasBuildScript: false },
  ])
})

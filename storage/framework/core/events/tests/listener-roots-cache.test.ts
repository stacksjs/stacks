import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listenerRoots } from '../src/discover'

const dirs: string[] = []

afterEach(() => {
  while (dirs.length > 0)
    rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('listenerRoots ignores Bun auto-install cache', () => {
  test('does not include a Bun install/cache @stacksjs/defaults directory when none is installed', () => {
    const base = mkdtempSync(join(tmpdir(), 'stacks-events-roots-empty-'))
    dirs.push(base)
    writeFileSync(join(base, 'package.json'), '{"name":"isolated-events-app"}')

    const roots = listenerRoots(base)
    expect(roots).toEqual([])
    expect(roots.some(root => /[/\\]install[/\\]cache[/\\]/.test(root))).toBe(false)
  })

  test('includes app/ and installed node_modules/@stacksjs/defaults/app when present', () => {
    const base = mkdtempSync(join(tmpdir(), 'stacks-events-roots-installed-'))
    dirs.push(base)
    writeFileSync(join(base, 'package.json'), '{"name":"installed-events-app"}')
    mkdirSync(join(base, 'app'), { recursive: true })
    mkdirSync(join(base, 'node_modules/@stacksjs/defaults/app'), { recursive: true })
    writeFileSync(join(base, 'node_modules/@stacksjs/defaults/package.json'), '{"name":"@stacksjs/defaults","version":"0.0.0"}')

    const roots = listenerRoots(base)
    expect(roots).toEqual([
      join(base, 'app'),
      join(base, 'node_modules/@stacksjs/defaults/app'),
    ])
  })
})

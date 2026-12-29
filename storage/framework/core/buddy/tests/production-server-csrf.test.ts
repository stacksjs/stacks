import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveCsrfMiddlewarePath } from '../src/production-server'

const dirs: string[] = []

afterEach(() => {
  while (dirs.length > 0)
    rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('production-server resolveCsrfMiddlewarePath ignores Bun auto-install cache', () => {
  test('returns vendored fallback rather than Bun install/cache when defaults are not installed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-prod-csrf-empty-'))
    dirs.push(dir)
    const previous = process.cwd()
    try {
      writeFileSync(join(dir, 'package.json'), '{"name":"isolated-prod-csrf"}')
      process.chdir(dir)
      const resolved = resolveCsrfMiddlewarePath()
      expect(resolved).not.toMatch(/[/\\]install[/\\]cache[/\\]/)
      expect(resolved).toBe(join(realpathSync(dir), 'storage/framework/defaults/app/Middleware/Csrf.ts'))
    }
    finally {
      process.chdir(previous)
    }
  })

  test('resolves installed node_modules/@stacksjs/defaults when present', () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-prod-csrf-installed-'))
    dirs.push(dir)
    const previous = process.cwd()
    try {
      writeFileSync(join(dir, 'package.json'), '{"name":"installed-prod-csrf"}')
      mkdirSync(join(dir, 'node_modules/@stacksjs/defaults/app/Middleware'), { recursive: true })
      writeFileSync(join(dir, 'node_modules/@stacksjs/defaults/package.json'), '{"name":"@stacksjs/defaults","version":"0.0.0"}')
      writeFileSync(join(dir, 'node_modules/@stacksjs/defaults/app/Middleware/Csrf.ts'), 'export default {}\n')
      process.chdir(dir)
      const resolved = resolveCsrfMiddlewarePath()
      expect(resolved).toBe(join(realpathSync(dir), 'node_modules/@stacksjs/defaults/app/Middleware/Csrf.ts'))
    }
    finally {
      process.chdir(previous)
    }
  })
})

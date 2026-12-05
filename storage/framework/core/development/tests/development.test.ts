import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

describe('development module', () => {
  const basePath = join(import.meta.dir, '..')

  test('package.json exists', () => {
    expect(existsSync(join(basePath, 'package.json'))).toBe(true)
  })

  test('index.ts entry point exists', () => {
    expect(existsSync(join(basePath, 'index.ts'))).toBe(true)
  })

  test('module exports an empty object (stub)', async () => {
    const mod = await import('../index')
    // The module exports nothing (export {})
    expect(mod).toBeDefined()
    expect(typeof mod).toBe('object')
  })

  test('module has no named exports', async () => {
    const mod = await import('../index')
    // Only 'default' or Symbol keys may exist on the module namespace
    const namedExports = Object.keys(mod).filter(k => k !== '__esModule')
    expect(namedExports.length).toBe(0)
  })

  test('package.json declares valid ESM exports, types, and deprecation description', async () => {
    const { readFileSync } = await import('node:fs')
    const pkg = JSON.parse(readFileSync(join(basePath, 'package.json'), 'utf-8'))
    expect(pkg.name).toBe('@stacksjs/development')
    expect(pkg.type).toBe('module')
    expect(pkg.private).toBe(true)
    expect(pkg.main).toBe('index.ts')
    expect(pkg.types).toBe('index.ts')
    expect(pkg.exports['.'].import).toBe('./index.ts')
    expect(pkg.description.toLowerCase()).toContain('deprecated')
  })
})

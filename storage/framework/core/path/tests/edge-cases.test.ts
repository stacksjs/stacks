import { describe, expect, test } from 'bun:test'
import {
  appPath,
  corePath,
  defaultsAppPath,
  resolveUserLibBase,
  siteConfigPath,
  storagePath,
  userActionsPath,
} from '../src'

describe('@stacksjs/path adversarial edge cases', () => {
  test('resolveUserLibBase picks root dir only when it exists and falls back to resources dir', () => {
    expect(resolveUserLibBase('/app/components', '/app/resources/components', p => p === '/app/components')).toBe('/app/components')
    expect(resolveUserLibBase('/app/components', '/app/resources/components', () => false)).toBe('/app/resources/components')
  })

  test('path helpers return absolute, normalized paths for empty and nested segments', () => {
    expect(appPath()).toMatch(/\/app$/)
    expect(appPath('Actions/Auth/LoginAction.ts')).toMatch(/\/app\/Actions\/Auth\/LoginAction\.ts$/)
    expect(storagePath('logs/stacks.log')).toMatch(/\/storage\/logs\/stacks\.log$/)
    expect(corePath('router/src/index.ts')).toMatch(/\/storage\/framework\/core\/router\/src\/index\.ts$/)
    expect(defaultsAppPath('Models/User.ts')).toMatch(/\/storage\/framework\/defaults\/app\/Models\/User\.ts$/)

    const rel = userActionsPath('FooAction.ts', { relative: true })
    expect(rel.startsWith('/')).toBe(false)
    expect(rel).toContain('FooAction.ts')
  })

  test('siteConfigPath falls back to site.config.ts when config/site.ts is absent', () => {
    const missingRoot = '/tmp/stacks-nonexistent-root-for-path-test'
    expect(siteConfigPath(missingRoot)).toBe(`${missingRoot}/site.config.ts`)
  })
})

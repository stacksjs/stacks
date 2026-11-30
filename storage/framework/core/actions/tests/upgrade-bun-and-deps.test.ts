import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyBunPinChanges,
  parseExactBunVersion,
  planBunPinChanges,
  resolveDependencyUpgradePlan,
} from '../src/upgrade/bun-pins'

describe('upgrade:bun and upgrade:dependencies edge cases', () => {
  let dir: string | undefined

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
      dir = undefined
    }
  })

  test('parseExactBunVersion accepts strict semver and rejects unsafe/range inputs', () => {
    expect(parseExactBunVersion('1.4.5')).toBe('1.4.5')
    expect(parseExactBunVersion('v1.4.5')).toBe('1.4.5')
    expect(parseExactBunVersion('  1.4.5 \n')).toBe('1.4.5')

    const invalid = [
      undefined,
      '',
      '   ',
      '^1.4.5',
      '>=1.4.5',
      '1.4',
      '1.4.5-canary.1',
      '1.4.5; rm -rf /',
      '1.4.5\nARG FOO=bar',
      'latest',
    ]
    for (const bad of invalid)
      expect(parseExactBunVersion(bad)).toBeNull()
  })

  test('plans and applies Bun pins across .bun-version, package.json, and cloud/Dockerfile without touching unrelated files', () => {
    dir = mkdtempSync(join(tmpdir(), 'stacks-bun-pins-'))
    mkdirSync(join(dir, 'cloud'), { recursive: true })
    writeFileSync(join(dir, '.bun-version'), '1.4.4\n', 'utf-8')
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: 'demo', engines: { bun: '>=1.4.4', node: '>=20' } }, null, 2)}\n`, 'utf-8')
    writeFileSync(join(dir, 'cloud/Dockerfile'), 'FROM oven/bun:1.4.4\nARG BUN_VERSION=1.4.4\nENV NODE_ENV=production\n', 'utf-8')
    writeFileSync(join(dir, 'unrelated.txt'), 'keep me untouched\n', 'utf-8')

    // Dry run reports all 3 changes without mutating disk
    const preview = applyBunPinChanges(dir, '1.4.5', { dryRun: true })
    expect(preview).toEqual([
      { kind: 'bun-version', file: '.bun-version', from: '1.4.4', to: '1.4.5' },
      { kind: 'package-json-engine', file: 'package.json', from: '>=1.4.4', to: '>=1.4.5' },
      { kind: 'dockerfile-arg', file: 'cloud/Dockerfile', from: '1.4.4', to: '1.4.5' },
    ])
    expect(readFileSync(join(dir, '.bun-version'), 'utf-8')).toBe('1.4.4\n')

    // Live run updates all 3 pins cleanly and preserves prefix + unrelated keys/files
    const applied = applyBunPinChanges(dir, '1.4.5')
    expect(applied).toHaveLength(3)
    expect(readFileSync(join(dir, '.bun-version'), 'utf-8')).toBe('1.4.5\n')
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8'))
    expect(pkg.engines).toEqual({ bun: '>=1.4.5', node: '>=20' })
    expect(readFileSync(join(dir, 'cloud/Dockerfile'), 'utf-8')).toContain('ARG BUN_VERSION=1.4.5')
    expect(readFileSync(join(dir, 'unrelated.txt'), 'utf-8')).toBe('keep me untouched\n')

    // Re-running is idempotent
    expect(planBunPinChanges(dir, '1.4.5')).toEqual([])
  })

  test('handles malformed package.json and missing optional files gracefully', () => {
    dir = mkdtempSync(join(tmpdir(), 'stacks-bun-pins-edge-'))
    writeFileSync(join(dir, 'package.json'), '{not-valid-json', 'utf-8')
    expect(planBunPinChanges(dir, '1.4.5')).toEqual([])
    expect(() => planBunPinChanges(dir!, 'bad-version')).toThrow('Invalid Bun version')
  })

  test('resolveDependencyUpgradePlan chooses pantry when pantry.lock exists, else bun', () => {
    dir = mkdtempSync(join(tmpdir(), 'stacks-deps-plan-'))
    expect(resolveDependencyUpgradePlan(dir)).toMatchObject({
      installer: 'bun',
      command: ['bun', 'update'],
    })

    writeFileSync(join(dir, 'pantry.lock'), 'lockfileVersion = 1\n', 'utf-8')
    expect(resolveDependencyUpgradePlan(dir)).toMatchObject({
      installer: 'pantry',
      command: ['pantry', 'update'],
    })
  })
})

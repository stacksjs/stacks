import { afterAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { FEATURE_NAMES } from '@stacksjs/features/names'
import { feature, listFeatures } from '../src/features'
import { config } from '../src/runtime'

/**
 * What `feature()` accepts, and what it answers for (stacksjs/stacks#2867).
 *
 * `feature(name: string)` made `feature('commrce')` a silent `false`. It now
 * takes the framework's names plus whatever an app declares in
 * `AppFeatureFlags`, so a typo is a compile error and an app's own flag still
 * works once declared. Checked with the real compiler, since test files are
 * outside every tsconfig and an `@ts-expect-error` here would prove nothing.
 */
describe('feature() names', () => {
  const root = join(import.meta.dir, '../../../../..')
  const dir = join(import.meta.dir, '.tmp-feature-flag-types')
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  function compile(name: string, source: string): string[] {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${name}.ts`), source)
    // Extends the framework config so `@stacksjs/config` resolves to source.
    writeFileSync(join(dir, `tsconfig.${name}.json`), JSON.stringify({
      extends: '../../../../tsconfig.framework.json',
      include: [`${name}.ts`],
      exclude: [],
    }))
    const tsc = Bun.spawnSync([process.execPath, join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '-p', join(dir, `tsconfig.${name}.json`)], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
    return `${tsc.stdout}${tsc.stderr}`.split('\n').filter(line => line.includes('error TS'))
  }

  it('makes a misspelled or undeclared name a compile error', () => {
    const errors = compile('typo', [
      `import { enableFeature, feature } from '@stacksjs/config'`,
      `feature('commerce')`,
      `feature('auth')`,
      `feature('email')`,
      `feature('commrce')`,
      `enableFeature('new-checkout')`,
      '',
    ].join('\n'))

    expect(errors).toHaveLength(2)
    expect(errors[0]).toContain(`typo.ts(5,9): error TS2345: Argument of type '"commrce"'`)
    expect(errors[1]).toContain(`typo.ts(6,15): error TS2345: Argument of type '"new-checkout"'`)
  }, 60_000)

  it('accepts a flag the app declares for itself', () => {
    const errors = compile('declared', [
      `import { enableFeature, feature } from '@stacksjs/config'`,
      `declare module '@stacksjs/config' {`,
      `  interface AppFeatureFlags { 'new-checkout': true }`,
      `}`,
      `enableFeature('new-checkout')`,
      `feature('new-checkout')`,
      '',
    ].join('\n'))

    expect(errors).toEqual([])
  }, 60_000)
})

describe('the gates feature() answers for', () => {
  it('reports email beside auth, the gate only the router used to know', () => {
    const names = Object.keys(listFeatures())
    expect(names).toContain('auth')
    expect(names).toContain('email')
  })

  it('forces email on in canonical mode, like every other framework name', () => {
    // Switched off in config, which canonical mode exists to ignore: generated
    // artifacts must not depend on one machine's config.
    const email = (config as unknown as { email: { enabled?: boolean } }).email
    const declared = email.enabled
    const before = process.env.STACKS_CANONICAL_FEATURES
    try {
      email.enabled = false
      delete process.env.STACKS_CANONICAL_FEATURES
      expect(feature('email')).toBe(false)

      process.env.STACKS_CANONICAL_FEATURES = '1'
      expect(feature('email')).toBe(true)
    }
    finally {
      email.enabled = declared
      if (before === undefined)
        delete process.env.STACKS_CANONICAL_FEATURES
      else
        process.env.STACKS_CANONICAL_FEATURES = before
    }
  })
})

// Config loads once per process, so this boots a child in a throwaway project (stacksjs/stacks#3680).
describe('an app without bundle config files', () => {
  it('has every bundle off', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stacks-config-bundles-'))
    try {
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'config-bundles-fixture', private: true }))
      mkdirSync(join(root, 'config'))
      const script = `
        const { listFeatures, overridesReady } = await import(${JSON.stringify(join(import.meta.dir, '../src/index.ts'))})
        await overridesReady
        console.log('RESULT=' + JSON.stringify(listFeatures()))
        process.exit(0)
      `
      const child = Bun.spawn([process.execPath, '-e', script], {
        cwd: root,
        env: { ...process.env, SKIP_CONFIG_VALIDATION: '', SKIP_CONFIG_LOADING: '' },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited])
      const features = JSON.parse(stdout.match(/RESULT=(.*)/)?.[1] ?? '{}')

      for (const name of FEATURE_NAMES)
        expect(features[name]).toBe(false)
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)
})

it('requires boolean opt-in for an installable bundle even when an env string is truthy', async () => {
  const { overrides, overridesReady } = await import('../src/runtime')
  await overridesReady
  const original = overrides.cms
  const canonical = process.env.STACKS_CANONICAL_FEATURES
  try {
    delete process.env.STACKS_CANONICAL_FEATURES
    config.set('cms' as string, { enabled: 'false' })
    expect(feature('cms')).toBe(false)
    config.set('cms' as string, { enabled: true })
    expect(feature('cms')).toBe(true)
  }
  finally {
    config.set('cms' as string, original)
    if (canonical === undefined)
      delete process.env.STACKS_CANONICAL_FEATURES
    else
      process.env.STACKS_CANONICAL_FEATURES = canonical
  }
})

import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { declaredPantryRange, declaredPantryWorkflowVersions, parsePantryVersion, resolvePantryToolchain } from '../src/pantry-toolchain'

function workspace(manifests: Record<string, object>): { cwd: string, done: () => void } {
  const cwd = mkdtempSync(join(tmpdir(), 'pantry-toolchain-'))
  for (const [file, manifest] of Object.entries(manifests)) {
    mkdirSync(join(cwd, file, '..'), { recursive: true })
    writeFileSync(join(cwd, file), JSON.stringify(manifest))
  }
  return { cwd, done: () => rmSync(cwd, { recursive: true, force: true }) }
}

const framework = {
  'package.json': { name: 'stacks' },
  'storage/framework/core/buddy/package.json': { name: '@stacksjs/buddy', dependencies: { 'ts-pantry': '^0.11.103' } },
}

const answers = (output: string, exitCode = 0) => () => ({ exitCode, stdout: output })

describe('the Pantry an installation caller selects', () => {
  it('enforces the caller declaration without an app SDK declaration and cannot weaken it with an app range', () => {
    const { cwd, done } = workspace({ 'package.json': { name: 'installed-app' } })
    const required = { range: '^9.8.7', file: '@stacksjs/buddy/package.json' }
    try {
      const options = { cwd, required, env: {}, probe: answers('pantry 9.8.7') }
      expect(resolvePantryToolchain(options)).toMatchObject({ ok: true, declared: '^9.8.7', declaredIn: required.file })
      writeFileSync(join(cwd, 'package.json'), JSON.stringify({ dependencies: { 'ts-pantry': '^0.0.1' } }))
      const old = resolvePantryToolchain({ ...options, probe: answers('pantry 0.0.1') })
      expect(old.ok).toBe(false)
      if (!old.ok) expect(old.message).toContain(required.file)
      writeFileSync(join(cwd, 'package.json'), JSON.stringify({ dependencies: { 'ts-pantry': '^10.0.0' } }))
      const stricterApp = resolvePantryToolchain(options)
      expect(stricterApp.ok).toBe(false)
      if (!stricterApp.ok) expect(stricterApp.message).toContain('package.json declares ts-pantry ^10.0.0')
    }
    finally { done() }
  })

  it('probes the exact selected relative executable in the installation cwd and effective environment', () => {
    const { cwd, done } = workspace({ 'package.json': { dependencies: { 'ts-pantry': '^9.8.7' } } })
    try {
      mkdirSync(join(cwd, 'tools'))
      writeFileSync(join(cwd, 'tools/pantry'), '#!/bin/sh\n[ "$PWD" = "$EXPECTED_CWD" ] || exit 42\nprintf "pantry %s\\n" "$EXPECTED_VERSION"\n', { mode: 0o755 })
      const result = resolvePantryToolchain({ cwd, bin: './tools/pantry', env: { PATH: '', PANTRY_BIN: '/unused/other-pantry', EXPECTED_CWD: realpathSync(cwd), EXPECTED_VERSION: '9.8.7' } })
      expect(result).toMatchObject({ ok: true, bin: './tools/pantry', version: '9.8.7' })
    }
    finally { done() }
  })

  it('resolves bare PATH from the supplied environment while ignoring an unrelated override', () => {
    const { cwd, done } = workspace({ 'package.json': { dependencies: { 'ts-pantry': '^9.8.7' } } })
    try {
      mkdirSync(join(cwd, 'bin'))
      writeFileSync(join(cwd, 'bin/pantry'), '#!/bin/sh\nprintf "pantry 9.8.7\\n"\n', { mode: 0o755 })
      expect(resolvePantryToolchain({ cwd, allowOverride: false, env: { PATH: join(cwd, 'bin'), PANTRY_BIN: '/unused/other-pantry' } })).toMatchObject({ ok: true, bin: 'pantry', version: '9.8.7' })
    }
    finally { done() }
  })
})

describe('the Pantry a release regenerates pantry.lock with', () => {
  it('rejects an older CI publisher even when the local executable satisfies the SDK', () => {
    const { cwd, done } = workspace({
      ...framework,
      'storage/framework/core/buddy/package.json': { dependencies: { 'ts-pantry': '^0.11.130' } },
    })
    const workflow = join(cwd, '.github/workflows/release.yml')
    mkdirSync(join(workflow, '..'), { recursive: true })
    writeFileSync(workflow, 'jobs:\n  npm:\n    steps:\n      - uses: pantry-pm/pantry/packages/action@old\n        with:\n          version: 0.11.127\n')
    try {
      const options = { cwd, env: {}, probe: answers('pantry 0.11.130') }
      const result = resolvePantryToolchain(options)
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.message).toContain('release.yml (npm): 0.11.127')
        expect(result.message).toContain('before any file changed')
      }
      writeFileSync(workflow, 'jobs:\n  npm:\n    steps:\n      - uses: pantry-pm/pantry/packages/action@qualified\n        with:\n          version: 0.11.130\n')
      const bootstrap = join(cwd, 'storage/framework/scripts/pantry-install')
      mkdirSync(join(bootstrap, '..'), { recursive: true })
      writeFileSync(bootstrap, 'PANTRY_VERSION="${PANTRY_VERSION:-0.11.127}"\n')
      expect(resolvePantryToolchain(options).ok).toBe(false)
      writeFileSync(bootstrap, 'PANTRY_VERSION="${PANTRY_VERSION:-0.11.130}"\n')
      expect(resolvePantryToolchain(options).ok).toBe(true)
    }
    finally { done() }
  })

  it('keeps the actual source, release, script, and template pins compatible with the declared SDK', () => {
    const root = resolve(import.meta.dir, '../../../../..')
    const declared = declaredPantryRange(root)
    expect(declared).toBeDefined()
    const pins = declaredPantryWorkflowVersions(root)
    expect(pins.some(pin => pin.file.endsWith('ci.yml'))).toBe(true)
    expect(pins.some(pin => pin.file.endsWith('release.yml') && pin.job === 'publish')).toBe(true)
    expect(pins.some(pin => pin.file.endsWith('native-cache-replay.yml'))).toBe(false)
    for (const pin of pins)
      expect(Bun.semver.satisfies(pin.version, declared!.range), `${pin.file} (${pin.job}) uses Pantry ${pin.version}`).toBe(true)

    const result = resolvePantryToolchain({ cwd: root, env: {}, probe: answers('pantry 0.11.231') })
    expect(result.ok, result.ok ? '' : result.message).toBe(true)
  })

  it('rejects drift in bootstrap, buddy, setup, workflow-template, or additional workflow files', () => {
    const { cwd, done } = workspace({
      ...framework,
      'storage/framework/core/buddy/package.json': { dependencies: { 'ts-pantry': '^0.11.205' } },
    })
    const options = { cwd, env: {}, probe: answers('pantry 0.11.231') }
    try {
      const extraWorkflow = join(cwd, '.github/workflows/extra.yml')
      mkdirSync(join(extraWorkflow, '..'), { recursive: true })
      writeFileSync(extraWorkflow, 'jobs:\n  audit:\n    steps:\n      - uses: pantry-pm/pantry/packages/action@old\n        with:\n          version: 0.11.199\n')
      expect(resolvePantryToolchain(options).ok).toBe(false)
      writeFileSync(extraWorkflow, 'jobs:\n  audit:\n    steps:\n      - uses: pantry-pm/pantry/packages/action@ok\n        with:\n          version: 0.11.231\n')
      expect(resolvePantryToolchain(options).ok).toBe(true)

      const template = join(cwd, 'storage/framework/core/buddy/src/workflow-template.ts')
      mkdirSync(join(template, '..'), { recursive: true })
      writeFileSync(template, "const v = config.pantry ?? '0.11.199'\n")
      expect(resolvePantryToolchain(options).ok).toBe(false)
      writeFileSync(template, "const v = config.pantry ?? '0.11.231'\n")
      expect(resolvePantryToolchain(options).ok).toBe(true)

      writeFileSync(join(cwd, 'bootstrap'), 'PANTRY_VERSION="${PANTRY_VERSION:-0.11.199}"\n')
      expect(resolvePantryToolchain(options).ok).toBe(false)
      writeFileSync(join(cwd, 'bootstrap'), 'PANTRY_VERSION="${PANTRY_VERSION:-0.11.231}"\n')
      expect(resolvePantryToolchain(options).ok).toBe(true)
    }
    finally { done() }
  })

  it('reads the version a Pantry CLI reports', () => {
    expect(parsePantryVersion('pantry 0.11.103 (986749281)')).toBe('0.11.103')
    expect(parsePantryVersion('pantry v0.11.80\n')).toBe('0.11.80')
    expect(parsePantryVersion('command not found')).toBeUndefined()
  })

  it('takes the declared range from buddy in the framework, and from the root manifest in an app', () => {
    const fw = workspace(framework)
    const app = workspace({ 'package.json': { name: 'app', devDependencies: { 'ts-pantry': '^0.11.90' } } })
    try {
      expect(declaredPantryRange(fw.cwd)).toEqual({ range: '^0.11.103', file: 'storage/framework/core/buddy/package.json' })
      expect(declaredPantryRange(app.cwd)).toEqual({ range: '^0.11.90', file: 'package.json' })
    }
    finally {
      fw.done()
      app.done()
    }
  })

  it('refuses a global Pantry older than the declared one, before anything changes', () => {
    const { cwd, done } = workspace(framework)
    try {
      const toolchain = resolvePantryToolchain({ cwd, env: {}, probe: answers('pantry 0.11.80 (36199c0e4)') })
      expect(toolchain.ok).toBe(false)
      if (!toolchain.ok) {
        expect(toolchain.message).toContain('Pantry 0.11.80')
        expect(toolchain.message).toContain('ts-pantry ^0.11.103')
        expect(toolchain.message).toContain('PANTRY_BIN')
      }
    }
    finally {
      done()
    }
  })

  it('accepts the declared Pantry, preferring PANTRY_BIN to whatever is on PATH', () => {
    const { cwd, done } = workspace(framework)
    try {
      const qualified = join(cwd, 'qualified-pantry')
      writeFileSync(qualified, '')
      const asked: string[] = []
      const toolchain = resolvePantryToolchain({
        cwd,
        env: { PANTRY_BIN: qualified },
        probe: (bin) => {
          asked.push(bin)
          return { exitCode: 0, stdout: 'pantry 0.11.103 (986749281)' }
        },
      })
      expect(asked).toEqual([qualified])
      expect(toolchain).toEqual({ ok: true, bin: qualified, version: '0.11.103', declared: '^0.11.103', declaredIn: 'storage/framework/core/buddy/package.json' })
    }
    finally {
      done()
    }
  })

  it('uses the Pantry on PATH, and says so, when PANTRY_BIN names a file that no longer exists', () => {
    const { cwd, done } = workspace(framework)
    try {
      const asked: string[] = []
      const toolchain = resolvePantryToolchain({
        cwd,
        env: { PANTRY_BIN: join(cwd, 'deleted/zig-out/bin/pantry') },
        probe: (bin) => {
          asked.push(bin)
          return { exitCode: 0, stdout: 'pantry 0.11.103 (986749281)' }
        },
      })
      expect(asked).toEqual(['pantry'])
      expect(toolchain).toMatchObject({ ok: true, bin: 'pantry', version: '0.11.103' })
      expect(toolchain.ok && toolchain.note).toContain('does not exist, so the Pantry on PATH was used')
    }
    finally {
      done()
    }
  })

  it('refuses a Pantry it cannot run, since the lock it would write is unknown', () => {
    const { cwd, done } = workspace(framework)
    try {
      const toolchain = resolvePantryToolchain({ cwd, env: {}, probe: answers('', 127) })
      expect(toolchain.ok).toBe(false)
      if (!toolchain.ok)
        expect(toolchain.message).toContain('could not run `pantry --version`')
    }
    finally {
      done()
    }
  })

  it('lets publishers select the same bare PATH executable they invoke', () => {
    const { cwd, done } = workspace(framework)
    try {
      const asked: string[] = []
      const toolchain = resolvePantryToolchain({ cwd, allowOverride: false, env: { PANTRY_BIN: '/local/release/pantry' }, probe: bin => {
        asked.push(bin)
        return { exitCode: 0, stdout: 'pantry 0.11.103' }
      } })
      expect(toolchain.ok).toBe(true)
      expect(asked).toEqual(['pantry'])
    }
    finally { done() }
  })

  it('gives PATH-only recovery guidance when a publisher cannot use an override', () => {
    const { cwd, done } = workspace(framework)
    try {
      for (const probe of [answers('pantry 0.11.80'), answers('', 127)]) {
        const toolchain = resolvePantryToolchain({ cwd, allowOverride: false, env: { PANTRY_BIN: '/qualified/pantry' }, probe })
        expect(toolchain.ok).toBe(false)
        if (!toolchain.ok) {
          expect(toolchain.message).toContain('PATH')
          expect(toolchain.message).not.toContain('Set PANTRY_BIN')
          expect(toolchain.message).not.toContain('set PANTRY_BIN')
        }
      }
    }
    finally { done() }
  })
})

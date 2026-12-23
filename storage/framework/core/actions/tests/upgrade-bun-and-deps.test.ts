import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import process from 'node:process'
import {
  applyBunPinChanges,
  parseExactBunVersion,
  planBunPinChanges,
  resolveDependencyUpgradePlan,
  resolveDependencyUpgradeTarget,
  resolveLatestStableBunVersion,
  runDependencyUpgrade,
  verifyBunLockfile,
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

  test('restores original pins when the frozen lockfile check fails', () => {
    dir = mkdtempSync(join(tmpdir(), 'stacks-bun-rollback-'))
    const original = '{"engines":{"bun":"^1.3.2"}}'
    writeFileSync(join(dir, 'package.json'), original)
    writeFileSync(join(dir, '.bun-version'), '1.3.2\r\n')
    writeFileSync(join(dir, 'bun.lock'), '{}')
    writeFileSync(join(dir, 'bun'), '#!/bin/sh\necho "stale lock" >&2\nexit 1\n', { mode: 0o755 })
    const action = new URL('../src/upgrade/bun.ts', import.meta.url).pathname
    const result = Bun.spawnSync([process.execPath, '--no-env-file', '--config=/dev/null', action, '--cwd', dir, '--version', '1.4.5'], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    })
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr.toString()).toContain('stale lock')
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(original)
    expect(readFileSync(join(dir, '.bun-version'), 'utf8')).toBe('1.3.2\r\n')
  })

  test('preserves compound or upper-bounded engines and spacing on simple minimums', () => {
    dir = mkdtempSync(join(tmpdir(), 'stacks-bun-range-'))
    for (const bun of ['>=1.3.2 <2', '<1.5.0', '1.x', '1.3.2 || 1.4.0', '>= 1.3.2']) {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ engines: { bun } }))
      applyBunPinChanges(dir, '1.4.5')
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      expect(pkg.engines.bun).toBe(bun === '>= 1.3.2' ? '>= 1.4.5' : bun)
    }
  })

  test('aligns all literal Bun arguments across Docker stages and leaves computed values intact', () => {
    dir = mkdtempSync(join(tmpdir(), 'stacks-bun-docker-'))
    mkdirSync(join(dir, 'cloud'))
    const path = join(dir, 'cloud/Dockerfile')
    const content = 'ARG BUN_VERSION=1.4.5\nFROM base\narg BUN_VERSION="1.3.1"\nARG BUN_VERSION=1.3.2\nARG BUN_VERSION=${BASE_VERSION}\n'
    writeFileSync(path, content)
    const preview = planBunPinChanges(dir, '1.4.5')
    expect(preview.map(change => change.from)).toEqual(['1.3.1', '1.3.2'])
    expect(applyBunPinChanges(dir, '1.4.5')).toEqual(preview)
    expect(readFileSync(path, 'utf8')).toBe(content.replace('1.3.1', '1.4.5').replace('1.3.2', '1.4.5'))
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
    expect(resolveDependencyUpgradePlan(dir, { which: () => '/stub/pantry' })).toMatchObject({
      installer: 'pantry',
      command: ['pantry', 'update'],
    })

    // Project-local pantry/.bin/pantry takes precedence over PATH/HOME
    const localPantry = join(dir, 'pantry', '.bin', 'pantry')
    mkdirSync(join(dir, 'pantry', '.bin'), { recursive: true })
    writeFileSync(localPantry, '#!/bin/sh\nexit 0\n', 'utf-8')
    expect(resolveDependencyUpgradePlan(dir, { which: () => '/stub/pantry' })).toMatchObject({
      installer: 'pantry',
      command: [localPantry, 'update'],
    })

    // Falls back to HOME/.local/bin/pantry when PATH has no pantry binary
    const fallbackHome = join(dir, 'home')
    const homePantry = join(fallbackHome, '.local', 'bin', 'pantry')
    mkdirSync(join(fallbackHome, '.local', 'bin'), { recursive: true })
    writeFileSync(homePantry, '#!/bin/sh\nexit 0\n', 'utf-8')
    rmSync(localPantry, { force: true })
    expect(resolveDependencyUpgradePlan(dir, {
      env: { HOME: fallbackHome, PATH: '' },
      which: () => null,
    })).toMatchObject({
      installer: 'pantry',
      command: [homePantry, 'update'],
    })
  })

  test('resolveDependencyUpgradeTarget and runDependencyUpgrade preserve cwd/project boundaries and propagate errors (#3279)', () => {
    dir = mkdtempSync(join(tmpdir(), 'stacks-deps-target-'))
    const subApp = join(dir, 'apps/web')
    mkdirSync(subApp, { recursive: true })

    expect(resolveDependencyUpgradeTarget({ cwd: dir }, '/ignored')).toBe(dir)
    expect(resolveDependencyUpgradeTarget({ cwd: dir, project: 'apps/web' }, '/ignored')).toBe(subApp)
    expect(resolveDependencyUpgradeTarget({ cwd: dir, project: subApp }, '/ignored')).toBe(subApp)
    expect(resolveDependencyUpgradeTarget({ cwd: dir, project: false }, '/ignored')).toBe(dir)

    // Missing target directory fails explicitly without spawning any command
    let spawned = false
    const missing = runDependencyUpgrade(join(dir, 'does-not-exist'), {
      spawn: () => {
        spawned = true
        return { exitCode: 0 }
      },
    })
    expect(missing.exitCode).toBe(1)
    expect(missing.message).toContain('does not exist')
    expect(spawned).toBe(false)

    // Spawn exception (e.g. ENOENT) fails explicitly instead of crashing
    const spawnErr = runDependencyUpgrade(subApp, {
      spawn: () => {
        throw new Error('ENOENT: pantry not found')
      },
    })
    expect(spawnErr.exitCode).toBe(1)
    expect(spawnErr.message).toContain('ENOENT: pantry not found')

    // Real nonzero exit code (17) is preserved rather than flattened to 0 or 1
    const nonzero = runDependencyUpgrade(subApp, {
      spawn: () => ({ exitCode: 17 }),
    })
    expect(nonzero.exitCode).toBe(17)
    expect(nonzero.message).toContain('exited with code 17')
  })

  test('resolveLatestStableBunVersion parses authenticated release metadata and rejects prereleases (#3517)', async () => {
    let seenAuth = ''
    const stable = await resolveLatestStableBunVersion({
      token: 'test-token-3517',
      fetchImpl: (async (_url, init) => {
        const headers = init?.headers as Record<string, string>
        seenAuth = headers.Authorization ?? ''
        return new Response(JSON.stringify({ tag_name: 'bun-v1.4.5', prerelease: false, draft: false }), { status: 200 })
      }) as typeof fetch,
    })
    expect(stable).toBe('1.4.5')
    expect(seenAuth).toBe('Bearer test-token-3517')

    await expect(resolveLatestStableBunVersion({
      fetchImpl: (async () => new Response(JSON.stringify({ tag_name: 'bun-v1.5.0-canary.1', prerelease: true }), { status: 200 })) as unknown as typeof fetch,
    })).rejects.toThrow(/draft or prerelease/)

    await expect(resolveLatestStableBunVersion({
      fetchImpl: (async () => new Response('rate limited', { status: 403 })) as unknown as typeof fetch,
    })).rejects.toThrow(/HTTP 403/)
  })

  test('verifyBunLockfile skips cleanly without bun.lock and exercises bun install --frozen-lockfile --dry-run when present (#3517)', () => {
    dir = mkdtempSync(join(tmpdir(), 'stacks-bun-lock-'))
    expect(verifyBunLockfile(dir).checked).toBe(false)

    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'lock-fixture', private: true }), 'utf-8')
    writeFileSync(join(dir, 'bun.lock'), '{\n  "lockfileVersion": 1,\n  "workspaces": { "": { "name": "lock-fixture" } },\n  "packages": {}\n}\n', 'utf-8')

    const okStub = join(dir, 'bun-ok.sh')
    writeFileSync(okStub, '#!/bin/sh\necho "args:$*"\nexit 0\n', 'utf-8')
    chmodSync(okStub, 0o755)
    const okRes = verifyBunLockfile(dir, okStub)
    expect(okRes.checked).toBe(true)
    expect(okRes.ok).toBe(true)

    const failStub = join(dir, 'bun-fail.sh')
    writeFileSync(failStub, '#!/bin/sh\necho "lockfile out of sync" >&2\nexit 1\n', 'utf-8')
    chmodSync(failStub, 0o755)
    const failRes = verifyBunLockfile(dir, failStub)
    expect(failRes.checked).toBe(true)
    expect(failRes.ok).toBe(false)
    expect(failRes.reason).toContain('lockfile out of sync')
  })

  test('upgrade/bun and upgrade/dependencies CLI entrypoints execute dry-run, apply pins, and propagate failures (#3517, #3280, #3279)', () => {
    dir = mkdtempSync(join(tmpdir(), 'stacks-upgrade-cli-'))
    mkdirSync(join(dir, 'cloud'), { recursive: true })
    writeFileSync(join(dir, '.bun-version'), '1.4.4\n', 'utf-8')
    writeFileSync(join(dir, 'cloud/Dockerfile'), 'ARG BUN_VERSION=1.4.4\n', 'utf-8')
    writeFileSync(join(dir, 'unrelated.txt'), 'untouched\n', 'utf-8')

    const bunAction = new URL('../src/upgrade/bun.ts', import.meta.url).pathname
    const depsAction = new URL('../src/upgrade/dependencies.ts', import.meta.url).pathname

    // Dry-run does not modify files
    const dryRun = Bun.spawnSync([process.execPath, '--no-env-file', '--config=/dev/null', bunAction, '--cwd', dir, '--version', '1.4.5', '--dry-run'], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(dryRun.exitCode).toBe(0)
    expect(dryRun.stdout.toString()).toContain('.bun-version: 1.4.4 -> 1.4.5')
    expect(dryRun.stdout.toString()).toContain('cloud/Dockerfile: 1.4.4 -> 1.4.5')
    expect(readFileSync(join(dir, '.bun-version'), 'utf-8')).toBe('1.4.4\n')

    // Live apply updates pins cleanly
    const liveRun = Bun.spawnSync([process.execPath, '--no-env-file', '--config=/dev/null', bunAction, '--cwd', dir, '--version', '1.4.5'], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(liveRun.exitCode).toBe(0)
    expect(readFileSync(join(dir, '.bun-version'), 'utf-8')).toBe('1.4.5\n')
    expect(readFileSync(join(dir, 'cloud/Dockerfile'), 'utf-8')).toBe('ARG BUN_VERSION=1.4.5\n')
    expect(readFileSync(join(dir, 'unrelated.txt'), 'utf-8')).toBe('untouched\n')

    // Dependencies dry-run reports exact plan
    const depsDry = Bun.spawnSync([process.execPath, '--no-env-file', '--config=/dev/null', depsAction, '--cwd', dir, '--dry-run'], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(depsDry.exitCode).toBe(0)
    expect(depsDry.stdout.toString()).toContain('bun update')

    // Dependencies live run propagates exact exit code 17 and records exact command/cwd (#3279)
    const stubBin = join(dir, 'stub-bin')
    mkdirSync(stubBin, { recursive: true })
    const logPath = join(dir, 'deps-invocations.log')
    const writeStub = (name: string, code: number): void => {
      const target = join(stubBin, name)
      writeFileSync(
        target,
        `#!/bin/sh\nprintf '%s|%s|%s\\n' "${name}" "$(pwd)" "$*" >> ${JSON.stringify(logPath)}\nexit ${code}\n`,
        'utf-8',
      )
      chmodSync(target, 0o755)
    }

    // 1. Bun project failure propagates exact exit code 17 without reporting success
    writeStub('bun', 17)
    writeStub('pantry', 99)
    const depsFail = Bun.spawnSync([process.execPath, '--no-env-file', '--config=/dev/null', depsAction, '--cwd', dir], {
      env: { ...process.env, PATH: `${stubBin}:${process.env.PATH ?? ''}` },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(depsFail.exitCode).toBe(17)
    expect(depsFail.stderr.toString()).toContain('bun update')

    // 2. Bun project with --project subpath runs in exact subpath with exact `update` argv
    const subProject = join(dir, 'sub-app')
    mkdirSync(subProject, { recursive: true })
    writeStub('bun', 0)
    const relCwd = relative(process.cwd(), dir)
    const depsSubOk = Bun.spawnSync([process.execPath, '--no-env-file', '--config=/dev/null', depsAction, '--cwd', relCwd, '--project', 'sub-app'], {
      env: { ...process.env, PATH: `${stubBin}:${process.env.PATH ?? ''}` },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(depsSubOk.exitCode, depsSubOk.stderr.toString()).toBe(0)

    // 3. Pantry project (pantry.lock) runs `pantry update` (never `bun`) and propagates exit 17
    const pantryProject = join(dir, 'pantry-app')
    mkdirSync(pantryProject, { recursive: true })
    writeFileSync(join(pantryProject, 'pantry.lock'), '{}\n', 'utf-8')
    writeStub('pantry', 17)
    const pantryFail = Bun.spawnSync([process.execPath, '--no-env-file', '--config=/dev/null', depsAction, '--cwd', pantryProject], {
      env: { ...process.env, PATH: `${stubBin}:${process.env.PATH ?? ''}` },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(pantryFail.exitCode).toBe(17)
    expect(pantryFail.stderr.toString()).toContain('pantry update')

    const lines = readFileSync(logPath, 'utf-8').trim().split('\n')
    expect(lines).toEqual([
      `bun|${realpathSync(dir)}|update`,
      `bun|${realpathSync(subProject)}|update`,
      `pantry|${realpathSync(pantryProject)}|update`,
    ])
  })
})

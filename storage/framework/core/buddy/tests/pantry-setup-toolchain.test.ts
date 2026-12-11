import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runIsolated } from '@stacksjs/testing/isolated'
import { dependencies, version as buddyVersion } from '../package.json'

// These real child processes exercise setup's public functions/registered CLI.
// The guarded executable records an install attempt and refuses it, so no
// package installation, network request or shell profile mutation can succeed.
const required = dependencies['ts-pantry']
const compatible = required.replace(/^\^/, '')

async function executable(file: string, source: string): Promise<void> {
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, `#!/bin/sh\n${source}\n`, { mode: 0o755 })
}

async function pantry(file: string, version: string, label: string, status = 0): Promise<void> {
  await executable(file, `
    printf '%s\\n' '${label}|'"$*" >> "$CALLS"
    if [ "$1" = --version ]; then printf '%s\\n' 'pantry ${version} (fixture)'; exit ${status}; fi
    printf 'guarded install reached\\n' >&2
    exit 93
  `)
}

async function fixture(run: (root: string, env: Record<string, string>) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'stacks-pantry-setup-'))
  try {
    await mkdir(join(root, 'bin'))
    await mkdir(join(root, 'home'))
    await mkdir(join(root, 'node_modules'))
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'setup-consumer', private: true, dependencies: { 'ts-pantry': required } }))
    await writeFile(join(root, 'tsconfig.json'), JSON.stringify({ extends: resolve(import.meta.dir, '../../tsconfig.build.json') }))
    const env = { PATH: join(root, 'bin'), HOME: join(root, 'home'), CALLS: join(root, 'calls'), APP_ENV: 'test', NODE_ENV: 'test' }
    for (const name of ['curl', 'bash'])
      await executable(join(root, 'bin', name), 'printf "unexpected acquisition\\n" >> "$CALLS"; exit 97')
    await run(root, env)
  }
  finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function driver(root: string, command = 'dependencies'): Promise<string> {
  const setup = pathToFileURL(resolve(import.meta.dir, '../src/commands/setup.ts')).href
  const file = join(root, 'driver.ts')
  await writeFile(file, command === 'dependencies'
    ? `import { ensurePantryDependencies } from ${JSON.stringify(setup)}; await ensurePantryDependencies(process.cwd())`
    : `import { cli } from '@stacksjs/cli'; import { setup } from ${JSON.stringify(setup)}; const buddy = cli('fixture'); setup(buddy); await buddy.parse([process.execPath, import.meta.path, 'setup:ios'])`)
  return file
}

async function invoke(root: string, env: Record<string, string>, command = 'dependencies') {
  return runIsolated(await driver(root, command), { cwd: root, env, inheritEnv: false, envFile: false, preload: [], timeoutMs: 30_000 })
}

async function calls(root: string): Promise<string> {
  return readFile(join(root, 'calls'), 'utf8').catch(() => '')
}

test('dependency setup refuses the actual older PATH command despite a compatible unrelated PANTRY_BIN', async () => {
  await fixture(async (root, env) => {
    await pantry(join(root, 'bin/pantry'), '0.0.1', 'old-path')
    await pantry(join(root, 'compatible-pantry'), compatible, 'unrelated')
    const result = await invoke(root, { ...env, PANTRY_BIN: join(root, 'compatible-pantry') })
    expect(result.timedOut).toBe(false)
    expect(result.code).not.toBe(0)
    expect(await calls(root)).toBe('old-path|--version\n')
    expect(result.stderr).toContain('0.0.1')
    expect(result.stderr).toContain(required)
  })
})

test.skipIf(process.platform !== 'darwin')('setup:ios checks its selected project executable instead of a compatible PATH command', async () => {
  await fixture(async (root, env) => {
    await pantry(join(root, 'bin/pantry'), compatible, 'path')
    await pantry(join(root, 'pantry/.bin/pantry'), '0.0.1', 'project')
    const result = await invoke(root, env, 'ios')
    expect(result.timedOut).toBe(false)
    expect(result.code).not.toBe(0)
    expect(await calls(root)).toBe('project|--version\n')
    expect(result.stderr).toContain('0.0.1')
    expect(result.stderr).toContain(required)
  })
})

test('dependency setup retains the installed Buddy SDK floor when the app declares no SDK or an older one', async () => {
  for (const declaration of [undefined, '^0.0.1']) {
    await fixture(async (root, env) => {
      await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'installed-app', dependencies: { '@stacksjs/buddy': buddyVersion, ...(declaration ? { 'ts-pantry': declaration } : {}) } }))
      await pantry(join(root, 'bin/pantry'), '0.0.1', 'path')
      const result = await invoke(root, env)
      expect(result.code).not.toBe(0)
      expect(await calls(root)).toBe('path|--version\n')
      expect(result.stderr).toContain('@stacksjs/buddy/package.json')
      expect(result.stderr).toContain(required)
    })
  }
})

test('dependency setup also enforces an app declaration stricter than the installed Buddy floor', async () => {
  await fixture(async (root, env) => {
    await writeFile(join(root, 'package.json'), JSON.stringify({ dependencies: { 'ts-pantry': '^999.0.0' } }))
    await pantry(join(root, 'bin/pantry'), compatible, 'path')
    const result = await invoke(root, env)
    expect(result.code).not.toBe(0)
    expect(await calls(root)).toBe('path|--version\n')
    expect(result.stderr).toContain('package.json declares ts-pantry ^999.0.0')
  })
})

test('known broken, malformed and interpreter-less PATH commands refuse before acquisition or install', async () => {
  for (const state of ['broken', 'malformed', 'interpreter']) {
    await fixture(async (root, env) => {
      const program = join(root, 'bin/pantry')
      await pantry(program, state === 'malformed' ? 'unknown' : compatible, 'path', state === 'broken' ? 42 : 0)
      if (state === 'interpreter')
        await writeFile(program, '#!/no-such-pantry-interpreter\n', { mode: 0o755 })
      const result = await invoke(root, env)
      expect(result.timedOut).toBe(false)
      expect(result.code).not.toBe(0)
      expect(await calls(root)).toBe(state === 'interpreter' ? '' : 'path|--version\n')
      expect(result.stderr).toContain('could not run `pantry --version`')
    })
  }
})

test('compatible PATH command proceeds to install and propagates the real guarded installation failure', async () => {
  await fixture(async (root, env) => {
    await pantry(join(root, 'bin/pantry'), compatible, 'path')
    const result = await invoke(root, env)
    expect(result.code).not.toBe(0)
    expect(await calls(root)).toBe('path|--version\npath|install --linker hoisted\n')
    expect(result.stderr).toContain('guarded install reached')
    expect(result.stdout + result.stderr).not.toContain('Installed project dependencies with Pantry')
  })
})

test('a missing command uses normal acquisition and validates the acquired actual PATH identity before install', async () => {
  for (const version of [compatible, '0.0.1']) {
    await fixture(async (root, env) => {
      await pantry(join(root, 'acquired-pantry'), version, 'acquired')
      await executable(join(root, 'storage/framework/scripts/pantry-install'), `
        printf 'acquisition\\n' >> "$CALLS"
        /bin/mkdir -p "$HOME/.local/bin"
        /bin/cp "$ACQUIRED" "$HOME/.local/bin/pantry"
      `)
      const result = await invoke(root, { ...env, ACQUIRED: join(root, 'acquired-pantry') })
      expect(result.timedOut).toBe(false)
      expect(result.code).not.toBe(0)
      expect(await calls(root)).toBe(`acquisition\nacquired|--version\n${version === compatible ? 'acquired|install --linker hoisted\n' : ''}`)
      expect(result.stderr).toContain(version === compatible ? 'guarded install reached' : required)
    })
  }
})

test('missing-command acquisition failure cannot proceed to dependency installation', async () => {
  await fixture(async (root, env) => {
    await executable(join(root, 'storage/framework/scripts/pantry-install'), 'printf "acquisition\\n" >> "$CALLS"; exit 42')
    const result = await invoke(root, env)
    expect(result.timedOut).toBe(false)
    expect(result.code).not.toBe(0)
    expect(await calls(root)).toBe('acquisition\n')
    expect(result.stdout + result.stderr).not.toContain('Installing project dependencies with Pantry')
  })
})

async function packageAcquisition(root: string, env: Record<string, string>, version = compatible, downloadStatus = 0, installerStatus = 0) {
  await symlink('/bin/sh', join(root, 'bin/sh'))
  const payload = join(root, 'payload.sh')
  await pantry(join(root, 'acquired-pantry'), version, 'acquired')
  await writeFile(payload, `printf "installer\\n" >> "$CALLS"\n/bin/mkdir -p "$HOME/.local/bin"\n/bin/cp "$ACQUIRED" "$HOME/.local/bin/pantry"\nexit ${installerStatus}\n`)
  await executable(join(root, 'bin/curl'), `
      printf 'download\\n' >> "$CALLS"
      output=
      while [ "$#" -gt 0 ]; do
        case "$1" in
          -o) output=$2; shift 2 ;;
          -fsSL) shift ;;
        https://raw.githubusercontent.com/pantry-pm/pantry/v*/public/install.sh) printf "%s\\n" "$1" >> "\${URLS:-/dev/null}"; shift ;;
          *) exit 98 ;;
        esac
      done
      if [ -n "$output" ]; then /bin/cp "$PAYLOAD" "$output"; else /bin/cat "$PAYLOAD"; fi
      exit ${downloadStatus}
    `)
  await unlink(join(root, 'bin/bash'))
  await symlink('/bin/bash', join(root, 'bin/bash'))
  await mkdir(join(root, 'downloads'))
  return { ...env, ACQUIRED: join(root, 'acquired-pantry'), PAYLOAD: payload, TMPDIR: join(root, 'downloads') }
}

test('package-app acquisition refuses a failed download even when its complete payload could install a compatible CLI', async () => {
  await fixture(async (root, env) => {
    const result = await invoke(root, await packageAcquisition(root, env, compatible, 23))
    expect(result.timedOut).toBe(false)
    expect(result.code).not.toBe(0)
    expect(await calls(root), result.stdout + result.stderr).toBe('download\n')
    expect(result.stderr).toContain('Could not download the Pantry installer. No installation was started.')
    expect(await readdir(join(root, 'downloads'))).toEqual([])
  })
})

test('package-app acquisition rejects installer failure even if it creates a compatible executable', async () => {
  await fixture(async (root, env) => {
    const result = await invoke(root, await packageAcquisition(root, env, compatible, 0, 42))
    expect(result.code).not.toBe(0)
    expect(await calls(root)).toBe('download\ninstaller\n')
    expect(await readdir(join(root, 'downloads'))).toEqual([])
  })
})

test('package-app acquisition validates its actual installed identity and propagates the guarded dependency install failure', async () => {
  for (const version of ['0.0.1', compatible]) {
    await fixture(async (root, env) => {
      const result = await invoke(root, await packageAcquisition(root, env, version))
      expect(result.timedOut).toBe(false)
      expect(result.code).not.toBe(0)
      expect(await calls(root)).toBe(`download\ninstaller\nacquired|--version\n${version === compatible ? 'acquired|install --linker hoisted\n' : ''}`)
      expect(await readdir(join(root, 'downloads'))).toEqual([])
      expect(result.stderr).toContain(version === compatible ? 'guarded install reached' : required)
    })
  }
})

test('package-app acquisition removes the owned installer when Bash cannot start or returns without a CLI', async () => {
  for (const failure of ['missing-bash', 'no-cli']) {
    await fixture(async (root, env) => {
      const childEnv = await packageAcquisition(root, env)
      if (failure === 'missing-bash')
        await unlink(join(root, 'bin/bash'))
      else
        await writeFile(join(root, 'payload.sh'), 'printf "installer\\n" >> "$CALLS"\n')
      const result = await invoke(root, childEnv)
      expect(result.timedOut).toBe(false)
      expect(result.code).not.toBe(0)
      expect(await calls(root)).toBe(`download\n${failure === 'no-cli' ? 'installer\n' : ''}`)
      expect(await readdir(join(root, 'downloads'))).toEqual([])
    })
  }
})

test('interrupted package-app acquisition settles its command and removes its owned temporary installer', async () => {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    for (const phase of ['download', 'installer']) {
      await fixture(async (root, env) => {
        const childEnv = await packageAcquisition(root, env)
        if (phase === 'download')
          await executable(join(root, 'bin/curl'), 'printf "%s" "$$" > "$READY"; exec /bin/sleep 30')
        else
          await writeFile(join(root, 'payload.sh'), 'printf "installer\\n" >> "$CALLS"; printf "%s" "$$" > "$READY"; exec /bin/sleep 30')
        const ready = join(root, 'ready')
        const child = Bun.spawn([process.execPath, '--no-env-file', await driver(root)], { cwd: root, env: { ...childEnv, READY: ready }, detached: true, stdout: 'pipe', stderr: 'pipe' })
        try {
          const deadline = performance.now() + 15_000
          let commandPid = Number.NaN
          while (performance.now() < deadline) {
            if (existsSync(ready)) {
              const parsed = Number((await readFile(ready, 'utf8')).trim())
              if (Number.isInteger(parsed) && parsed > 0) {
                commandPid = parsed
                break
              }
            }
            await Bun.sleep(10)
          }
          expect(Number.isInteger(commandPid) && commandPid > 0).toBe(true)
          child.kill(signal)
          const settled = await Promise.race([child.exited, Bun.sleep(3000).then(() => { throw new Error('Interrupted acquisition did not settle') })])
          const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
          expect(settled, stdout + stderr).not.toBe(0)
          expect(() => process.kill(commandPid, 0)).toThrow()
          expect(await readdir(join(root, 'downloads'))).toEqual([])
          expect(await calls(root)).toBe(phase === 'download' ? '' : 'download\ninstaller\n')
        }
        finally {
          try { process.kill(-child.pid, 'SIGKILL') }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
          await child.exited
        }
      })
    }
  }
})

test('a timed-out package-app download cannot start its installer and removes its owned file', async () => {
  await fixture(async (root, env) => {
    const childEnv = await packageAcquisition(root, env)
    await executable(join(root, 'bin/curl'), 'printf "download\\n" >> "$CALLS"; exec /bin/sleep 30')
    const result = await invoke(root, { ...childEnv, PANTRY_INSTALL_TIMEOUT_MS: '50' })
    expect(result.timedOut).toBe(false)
    expect(result.code).not.toBe(0)
    // The finite command may time out before its interpreter is scheduled.
    // Either way, the native timeout must be the cause and no installer ran.
    expect(['', 'download\n']).toContain(await calls(root))
    expect(await readdir(join(root, 'downloads'))).toEqual([])
    expect(result.stderr).toContain('timed out')
    expect(result.stderr).toContain('No installation was started')
  })
})

test.skipIf(process.platform !== 'darwin')('setup:ios refuses a broken explicit override before install instead of accepting a good PATH command', async () => {
  await fixture(async (root, env) => {
    await pantry(join(root, 'bin/pantry'), compatible, 'path')
    await pantry(join(root, 'broken-pantry'), compatible, 'override', 42)
    const result = await invoke(root, { ...env, PANTRY_BIN: join(root, 'broken-pantry') }, 'ios')
    expect(result.code).not.toBe(0)
    expect(await calls(root)).toBe('override|--version\n')
    expect(result.stderr).toContain('could not run')
  })
})

test.skipIf(process.platform !== 'darwin')('setup:ios probes and executes the same compatible relative override', async () => {
  await fixture(async (root, env) => {
    await pantry(join(root, 'bin/pantry'), '0.0.1', 'path')
    await pantry(join(root, 'tools/pantry'), compatible, 'relative')
    const result = await invoke(root, { ...env, PANTRY_BIN: './tools/pantry' }, 'ios')
    expect(result.code).not.toBe(0)
    expect(await calls(root)).toContain('relative|--version\nrelative|install --user --no-save ')
    expect(result.stderr).toContain('guarded install reached')
    expect(await calls(root)).not.toContain('path|')
  })
})

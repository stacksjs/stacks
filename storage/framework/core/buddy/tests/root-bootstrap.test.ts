import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const bootstrap = resolve(import.meta.dir, '../../../../../bootstrap')
const fixtureVersion = '9.8.7'
type Shape = 'framework' | 'package'

async function executable(file: string, source: string): Promise<void> {
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, `#!/bin/sh\n${source}\n`, { mode: 0o755 })
}

async function fixture(run: (root: string, project: string, env: Record<string, string>) => Promise<void>, shape: Shape = 'framework') {
  const root = await mkdtemp(join(tmpdir(), 'stacks-root-bootstrap-'))
  const project = join(root, 'project')
  try {
    for (const name of ['bin', 'home', 'downloads', 'project'])
      await mkdir(join(root, name))
    if (shape === 'framework') {
      await mkdir(join(project, 'storage/framework/core/buddy/src'), { recursive: true })
      await writeFile(join(project, 'storage/framework/core/buddy/src/cli.ts'), '')
    }
    else {
      await writeFile(join(project, 'package.json'), '{"dependencies":{"stacks":"0.75.424"}}\n')
      await mkdir(join(project, 'node_modules/@stacksjs/buddy/dist'), { recursive: true })
      await writeFile(join(project, 'node_modules/@stacksjs/buddy/dist/cli.js'), '')
    }
    await executable(join(project, 'buddy'), 'printf "buddy|%s\\n" "$*" >> "$CALLS"; exit 91')
    const env = { PATH: join(root, 'bin'), HOME: join(root, 'home'), TMPDIR: join(root, 'downloads'), CALLS: join(root, 'calls'), PANTRY_VERSION: fixtureVersion, STACKS_VERSION: '0.75.424' }
    for (const name of ['cat', 'grep', 'tr', 'mkdir', 'mktemp', 'rm', 'chmod', 'mv', 'ln', 'unzip']) {
      // Prefer real OS binaries over Pantry coreutils shims, whose relative wrapper paths break when symlinked into a minimal PATH.
      const command = Bun.which(name, { PATH: '/usr/bin:/bin' }) ?? Bun.which(name)
      if (!command) throw new Error(`The root bootstrap fixture requires ${name}`)
      await symlink(command, join(root, 'bin', name))
    }
    await executable(join(root, 'bin/curl'), 'printf "unexpected download\\n" >> "$CALLS"; exit 97')
    await run(root, project, env)
  }
  finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function pantry(root: string, version: string, status = 0, suffix = ' (fixture)') {
  await executable(join(root, 'bin/pantry'), `printf 'pantry|%s\\n' "$*" >> "$CALLS"; printf '%s\\n' 'pantry ${version}${suffix}'; exit ${status}`)
}

async function shell(project: string, env: Record<string, string>, args: string[] = [], pipe = false) {
  const child = Bun.spawn(['/bin/sh', ...(pipe ? ['-s', '--'] : [bootstrap]), ...args], { cwd: project, env, detached: true, stdin: pipe ? new Blob([await readFile(bootstrap)]) : 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 10_000 })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  return { code, stdout, stderr }
}

async function calls(root: string) {
  return readFile(join(root, 'calls'), 'utf8').catch(() => '')
}

test('the actual root entry rejects an older existing Pantry before Buddy in framework and package projects', async () => {
  for (const shape of ['framework', 'package'] as const) {
    await fixture(async (root, project, env) => {
      await pantry(root, '0.0.1')
      const result = await shell(project, env, ['--yes'])
      expect(result.code).not.toBe(0)
      expect(await calls(root)).toBe('pantry|--version\n')
      expect(result.stderr).toContain(fixtureVersion)
      expect(await readdir(join(root, 'downloads'))).toEqual([])
      expect(await readdir(join(root, 'home'))).toEqual([])
    }, shape)
  }
})

test('known broken, malformed and prefix-colliding commands refuse without acquisition or replacement', async () => {
  for (const [version, status] of [['unknown', 0], [fixtureVersion, 42], ['9.8.6', 0], ['9.9.0', 0], ['10.8.7', 0], ['9.8', 0], ['9.8.7.1', 0]] as const) {
    await fixture(async (root, project, env) => {
      await pantry(root, version, status)
      const before = await readFile(join(root, 'bin/pantry'))
      const result = await shell(project, env, ['--yes'])
      expect(result.code).not.toBe(0)
      expect(await calls(root)).toBe('pantry|--version\n')
      expect(result.stderr).toContain(fixtureVersion)
      expect(await readFile(join(root, 'bin/pantry'))).toEqual(before)
      expect(await readdir(join(root, 'home'))).toEqual([])
    })
  }
})

test('a newer release in the pinned series on PATH is accepted, as Buddy\'s declared range accepts it', async () => {
  for (const version of ['9.8.8', '9.8.71']) {
    await fixture(async (root, project, env) => {
      await pantry(root, version)
      const result = await shell(project, env)
      expect(result.code).toBe(91)
      expect(await calls(root)).toBe('pantry|--version\nbuddy|setup --skip-aws\n')
    })
  }
})

test('matching actual PATH identity reaches Buddy and preserves its refusal instead of reporting successful setup', async () => {
  for (const shape of ['framework', 'package'] as const) {
    await fixture(async (root, project, env) => {
      await pantry(root, fixtureVersion)
      const result = await shell(project, { ...env, PANTRY_BIN: '/unrelated/other-pantry' })
      expect(result.code).toBe(91)
      expect(await calls(root)).toBe('pantry|--version\nbuddy|setup --skip-aws\n')
      expect(result.stdout).not.toContain('Project bootstrapped successfully')
    }, shape)
  }
})

// These are authored external transport/extractor boundaries. They never
// download a distribution or claim a real Pantry installation. The root
// script, version probe, staging/publish and Buddy handoff all execute for real.
async function acquisition(root: string, env: Record<string, string>, version = fixtureVersion, status = 0) {
  const payload = join(root, 'pantry-payload')
  await executable(payload, `printf 'pantry|%s\\n' "$*" >> "$CALLS"; printf '%s\\n' 'pantry ${version} (fixture)'; exit ${status}`)
  await executable(join(root, 'bin/uname'), 'case "$1" in -s) printf "%s\\n" "$FIXTURE_OS" ;; -m) printf "%s\\n" "$FIXTURE_ARCH" ;; *) exit 98 ;; esac')
  await executable(join(root, 'bin/curl'), `
    output=
    while [ "$#" -gt 0 ]; do
      case "$1" in
        -fsSL) shift ;;
        -o) output=$2; shift 2 ;;
        -w) shift 2 ;;
        https://*) url=$1; shift ;;
        *) exit 98 ;;
      esac
    done
    printf 'curl|%s\\n' "$url" >> "$CALLS"
    if [ "$url" = https://github.com/stacksjs/stacks/releases/latest ]; then
      printf 'https://github.com/stacksjs/stacks/releases/tag/v%s' "$FIXTURE_STACKS_RELEASE"
      exit "$SOURCE_CURL_STATUS"
    fi
    case "$url" in
      https://github.com/stacksjs/stacks/archive/*)
        printf 'stacks archive\\n' > "$output"; exit "$SOURCE_CURL_STATUS" ;;
    esac
    printf 'pantry archive\\n' > "$output"
    exit "$CURL_STATUS"
  `)
  await unlink(join(root, 'bin/unzip'))
  await executable(join(root, 'bin/unzip'), `
    while [ "$#" -gt 0 ]; do
      case "$1" in -d) destination=$2; shift 2 ;; *.zip) archive=$1; shift ;; *) shift ;; esac
    done
    if [ "$(/bin/cat "$archive")" = 'stacks archive' ]; then
      printf 'extract-project\\n' >> "$CALLS"
      if [ "$BAD_SOURCE_LAYOUT" != 1 ]; then
        /bin/mkdir -p "$destination/stacks-$FIXTURE_STACKS_RELEASE/storage/framework/core/buddy/src"
        : > "$destination/stacks-$FIXTURE_STACKS_RELEASE/storage/framework/core/buddy/src/cli.ts"
        /bin/cp "$NEW_BUDDY" "$destination/stacks-$FIXTURE_STACKS_RELEASE/buddy"
      fi
      exit 0
    fi
    printf 'extract\\n' >> "$CALLS"
    case "$archive" in */pantry-windows-*) binary=pantry.exe ;; *) binary=pantry ;; esac
    if [ "$EXTRACT_NO_CLI" != 1 ]; then /bin/cp "$PAYLOAD" "$destination/$binary"; fi
    exit "$EXTRACT_STATUS"
  `)
  return { ...env, PAYLOAD: payload, FIXTURE_OS: 'Darwin', FIXTURE_ARCH: 'arm64', CURL_STATUS: '0', EXTRACT_STATUS: '0', EXTRACT_NO_CLI: '0', SOURCE_CURL_STATUS: '0', BAD_SOURCE_LAYOUT: '0', FIXTURE_STACKS_RELEASE: '0.75.424', NEW_BUDDY: join(root, 'project/buddy') }
}

async function stagingFiles(root: string) {
  return readdir(join(root, 'home/.local/bin')).catch(() => [])
}

for (const kind of ['regular', 'directory', 'symlink']) {
  test(`publication preserves a racing ${kind} at the actual native publication boundary`, async () => {
    await fixture(async (root, project, env) => {
      const childEnv = await acquisition(root, env)
      const destination = join(root, 'home/.local/bin/pantry')
      const reference = join(root, 'foreign-command')
      const foreignDirectory = join(root, 'foreign-directory')
      await writeFile(reference, '#!/bin/sh\nprintf "foreign executed\\n" >> "$CALLS"\nexit 92\n')
      await mkdir(foreignDirectory)
      await writeFile(join(foreignDirectory, 'keep'), 'foreign directory content\n')
      const foreignDirectoryMode = (await lstat(foreignDirectory)).mode & 0o777
      const symlinkReference = join(root, 'reference-symlink')
      if (kind === 'symlink') await symlink(foreignDirectory, symlinkReference)
      // Instrument both supported public OS commands. If production changes
      // the command or bypasses PATH, the mandatory race marker fails the test.
      for (const command of ['mv', 'ln']) {
        await unlink(join(root, 'bin', command))
        await executable(join(root, 'bin', command), `
          set -eu
          [ "$#" -eq 2 ]
          case "$RACE_KIND" in
            regular) /bin/cp "$RACE_REFERENCE" "$RACE_DESTINATION"; /bin/chmod 550 "$RACE_DESTINATION" ;;
            directory) /bin/mkdir "$RACE_DESTINATION"; /bin/cp "$RACE_FOREIGN_DIRECTORY/keep" "$RACE_DESTINATION/keep"; /bin/chmod 750 "$RACE_DESTINATION" ;;
            symlink) /bin/ln -s "$RACE_FOREIGN_DIRECTORY" "$RACE_DESTINATION" ;;
          esac
          printf 'foreign-race|%s\\n' "$RACE_KIND" >> "$CALLS"
          exec /bin/${command} "$@"
        `)
      }
      const result = await shell(project, { ...childEnv, RACE_KIND: kind, RACE_DESTINATION: destination, RACE_REFERENCE: reference, RACE_FOREIGN_DIRECTORY: foreignDirectory }, ['--yes'])
      expect(result.code).not.toBe(0)
      const trace = await calls(root)
      expect(trace).toContain(`foreign-race|${kind}\n`)
      if (kind === 'regular') {
        expect(await readFile(destination)).toEqual(await readFile(reference))
        expect((await lstat(destination)).mode & 0o777).toBe(0o550)
      }
      else if (kind === 'directory') {
        expect((await lstat(destination)).isDirectory()).toBe(true)
        expect((await lstat(destination)).mode & 0o777).toBe(0o750)
        expect(await readdir(destination)).toEqual(['keep'])
        expect(await readFile(join(destination, 'keep'), 'utf8')).toBe('foreign directory content\n')
      }
      else {
        expect((await lstat(destination)).isSymbolicLink()).toBe(true)
        expect((await lstat(destination)).mode & 0o777).toBe((await lstat(symlinkReference)).mode & 0o777)
        expect(await readlink(destination)).toBe(foreignDirectory)
        expect((await lstat(foreignDirectory)).mode & 0o777).toBe(foreignDirectoryMode)
        expect(await readdir(foreignDirectory)).toEqual(['keep'])
        expect(await readFile(join(foreignDirectory, 'keep'), 'utf8')).toBe('foreign directory content\n')
      }
      expect(trace).not.toContain('buddy|')
      expect(trace).not.toContain('foreign executed')
      expect(await stagingFiles(root)).toEqual(['pantry'])
      expect(await readdir(join(root, 'downloads'))).toEqual([])
    })
  })
}

test('approved missing acquisition selects official pinned platform assets, validates staging and rechecks the actual published command', async () => {
  for (const [os, arch, asset] of [['Darwin', 'arm64', 'darwin-arm64'], ['Darwin', 'x86_64', 'darwin-x64'], ['Linux', 'aarch64', 'linux-arm64'], ['Linux', 'amd64', 'linux-x64'], ['MINGW64_NT-10.0', 'x86_64', 'windows-x64']] as const) {
    await fixture(async (root, project, env) => {
      const childEnv = await acquisition(root, env)
      const result = await shell(project, { ...childEnv, FIXTURE_OS: os, FIXTURE_ARCH: arch }, ['--yes'])
      expect(result.code, result.stdout + result.stderr).toBe(91)
      expect(await calls(root)).toBe(`curl|https://github.com/pantry-pm/pantry/releases/download/v${fixtureVersion}/pantry-${asset}.zip\nextract\npantry|--version\npantry|--version\nbuddy|setup --skip-aws\n`)
      expect(await stagingFiles(root)).toEqual([asset === 'windows-x64' ? 'pantry.exe' : 'pantry'])
      expect(await readdir(join(root, 'downloads'))).toEqual([])
      expect(await readdir(join(root, 'home'))).toEqual(['.local'])
    })
  }
})

test('download, extraction and staged identity failures never publish a command or reach Buddy', async () => {
  for (const failure of ['download', 'extract', 'absent', 'version', 'nonfunctional']) {
    await fixture(async (root, project, env) => {
      const childEnv = await acquisition(root, env, failure === 'version' ? '0.0.1' : fixtureVersion, failure === 'nonfunctional' ? 42 : 0)
      const result = await shell(project, { ...childEnv, CURL_STATUS: failure === 'download' ? '23' : '0', EXTRACT_STATUS: failure === 'extract' ? '42' : '0', EXTRACT_NO_CLI: failure === 'absent' ? '1' : '0' }, ['--yes'])
      expect(result.code).not.toBe(0)
      const trace = await calls(root)
      expect(trace).toContain('curl|https://github.com/pantry-pm/pantry/releases/download/')
      expect(trace).not.toContain('buddy|')
      if (failure === 'download') expect(trace).not.toContain('extract')
      expect(await stagingFiles(root)).toEqual([])
      expect(await readdir(join(root, 'downloads'))).toEqual([])
      expect(result.stdout).not.toContain('Pantry installed to')
    })
  }
})

test('unsupported acquisition platforms and an unselected existing destination refuse before download', async () => {
  for (const failure of ['os', 'arch', 'destination']) {
    await fixture(async (root, project, env) => {
      const childEnv = await acquisition(root, env)
      if (failure === 'destination')
        await executable(join(root, 'home/.local/bin/pantry'), 'exit 42')
      const result = await shell(project, { ...childEnv, FIXTURE_OS: failure === 'os' ? 'OtherOS' : 'Linux', FIXTURE_ARCH: failure === 'arch' ? 'other-arch' : 'x86_64' }, ['--yes'])
      expect(result.code).not.toBe(0)
      expect(await calls(root)).toBe('')
      expect(result.stderr).toContain(failure === 'destination' ? 'has not been replaced' : 'Unsupported Pantry bootstrap')
      if (failure === 'destination') expect(await readFile(join(root, 'home/.local/bin/pantry'), 'utf8')).toBe('#!/bin/sh\nexit 42\n')
    })
  }
})

test('a missing command without a controlling terminal requires explicit consent before project creation or downloads', async () => {
  for (const mode of ['existing', 'new']) {
    await fixture(async (root, project, env) => {
      const result = await shell(mode === 'existing' ? project : root, env, mode === 'existing' ? [] : ['new-project'])
      expect(result.code).not.toBe(0)
      expect(result.stdout + result.stderr).toContain('--yes')
      expect(await calls(root)).toBe('')
      expect(await readdir(root)).not.toContain('new-project')
      expect(await readdir(join(root, 'home'))).toEqual([])
    })
  }
})

async function terminalShell(project: string, env: Record<string, string>, answer: string) {
  let output = '', prompted = false
  const child = Bun.spawn(['/bin/sh', bootstrap], {
    cwd: project, env, timeout: 10_000,
    terminal: {
      data(terminal, bytes) {
        output += new TextDecoder().decode(bytes)
        if (!prompted && output.includes('Continue?')) {
          prompted = true
          terminal.write(answer)
        }
      },
    },
  })
  try {
    const code = await child.exited
    return { code, output, prompted }
  }
  finally {
    child.terminal?.close()
  }
}

test('actual terminal refusal and EOF never imply installation consent', async () => {
  for (const answer of ['n\n', '\x04']) {
    await fixture(async (root, project, env) => {
      const result = await terminalShell(project, await acquisition(root, env), answer)
      expect(result.prompted, result.output).toBe(true)
      expect(result.code).not.toBe(0)
      expect(await calls(root)).toBe('')
      expect(await readdir(join(root, 'home'))).toEqual([])
    })
  }
})

test('actual terminal Yes and explicit Enter preserve the advertised acquisition consent', async () => {
  for (const answer of ['yes\n', '\n']) {
    await fixture(async (root, project, env) => {
      const result = await terminalShell(project, await acquisition(root, env), answer)
      expect(result.prompted, result.output).toBe(true)
      expect(result.code, result.output).toBe(91)
      expect(await calls(root)).toContain('buddy|setup --skip-aws\n')
      expect(await stagingFiles(root)).toEqual(['pantry'])
    })
  }
})

test('the complete entry runs from stdin before any checkout-local helper or Bun exists', async () => {
  await fixture(async (root, project, env) => {
    const result = await shell(project, await acquisition(root, env), ['--yes'], true)
    expect(result.code, result.stdout + result.stderr).toBe(91)
    expect(await calls(root)).toContain('pantry|--version\npantry|--version\nbuddy|setup --skip-aws\n')
    expect(await stagingFiles(root)).toEqual(['pantry'])
  })
})

test('stdin new-project flow validates Pantry then downloads the selected source and runs its project Buddy', async () => {
  await fixture(async (root, project, env) => {
    const result = await shell(join(project, '..'), await acquisition(root, env), ['--yes', 'created-project'], true)
    expect(result.code, result.stdout + result.stderr).toBe(91)
    const trace = await calls(root)
    expect(trace).toContain('pantry|--version\npantry|--version\ncurl|https://github.com/stacksjs/stacks/archive/refs/tags/v0.75.424.zip\nextract-project\nbuddy|setup --skip-aws\n')
    expect(await readdir(join(root, 'created-project/storage/framework'))).toEqual(['core'])
    expect(await readdir(join(root, 'downloads'))).toEqual([])
    expect(result.stdout).not.toContain('Project bootstrapped successfully')
  })
})

test('new-project default release discovery remains owned before the ordinary archive flow', async () => {
  await fixture(async (root, project, env) => {
    await pantry(root, fixtureVersion)
    const childEnv: Record<string, string> = await acquisition(root, env)
    delete childEnv.STACKS_VERSION
    const result = await shell(join(project, '..'), childEnv, ['--yes', 'created-project'])
    expect(result.code, result.stdout + result.stderr).toBe(91)
    expect(await calls(root)).toBe('pantry|--version\ncurl|https://github.com/stacksjs/stacks/releases/latest\ncurl|https://github.com/stacksjs/stacks/archive/refs/tags/v0.75.424.zip\nextract-project\nbuddy|setup --skip-aws\n')
    expect(await readdir(join(root, 'downloads'))).toEqual([])
  })
})

test('default pinned identity accepts the official CLI output shape without requiring an override', async () => {
  const installer = await readFile(resolve(import.meta.dir, '../../../scripts/pantry-install'), 'utf8')
  const pin = installer.match(/PANTRY_VERSION:-([0-9.]+)/)?.[1]
  if (!pin) throw new Error('The framework installer must declare its exact Pantry pin')
  for (const suffix of ['', ' (commit)']) {
    await fixture(async (root, project, env) => {
      await pantry(root, pin, 0, suffix)
      const childEnv = { ...env }
      delete childEnv.PANTRY_VERSION
      const result = await shell(project, childEnv)
      expect(result.code, result.stdout + result.stderr).toBe(91)
      expect(await calls(root)).toBe('pantry|--version\nbuddy|setup --skip-aws\n')
    })
  }
})

test('source lookup/transfer failure and invalid archive layout cannot create or accept a project', async () => {
  for (const failure of ['lookup', 'transfer', 'layout']) {
    await fixture(async (root, project, env) => {
      await pantry(root, fixtureVersion)
      const childEnv: Record<string, string> = { ...await acquisition(root, env), SOURCE_CURL_STATUS: failure === 'layout' ? '0' : '23', BAD_SOURCE_LAYOUT: failure === 'layout' ? '1' : '0' }
      if (failure === 'lookup') delete childEnv.STACKS_VERSION
      const result = await shell(join(project, '..'), childEnv, ['--yes', 'created-project'])
      expect(result.code).not.toBe(0)
      expect(await calls(root)).not.toContain('buddy|')
      expect(await readdir(root)).not.toContain('created-project')
      expect(await readdir(join(root, 'downloads'))).toEqual([])
    })
  }
})

test('a colliding project name refuses before acquiring tools or downloading a source archive', async () => {
  await fixture(async (root, project, env) => {
    const result = await shell(join(project, '..'), env, ['--yes', 'project'])
    expect(result.code).not.toBe(0)
    expect(result.stdout).toContain('already exists')
    expect(await calls(root)).toBe('')
  })
})

test('interrupting owned download or extraction settles its process and cleans only its staging directory', async () => {
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) {
    for (const phase of ['curl', 'unzip']) {
      await fixture(async (root, project, env) => {
        const childEnv = await acquisition(root, env)
        await executable(join(root, 'bin', phase), 'printf "%s" "$$" > "$READY"; exec /bin/sleep 30')
        const ready = join(root, 'ready')
        const child = Bun.spawn(['/bin/sh', bootstrap, '--yes'], { cwd: project, env: { ...childEnv, READY: ready }, detached: true, stdout: 'pipe', stderr: 'pipe' })
        try {
          const deadline = performance.now() + 3000
          while (!existsSync(ready) && performance.now() < deadline)
            await Bun.sleep(10)
          expect(existsSync(ready)).toBe(true)
          const pid = Number(await readFile(ready, 'utf8'))
          child.kill(signal)
          const code = await Promise.race([child.exited, Bun.sleep(3000).then(() => { throw new Error('Interrupted bootstrap did not settle') })])
          const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
          expect(code, stdout + stderr).toBe(signal === 'SIGHUP' ? 129 : signal === 'SIGINT' ? 130 : 143)
          expect(() => process.kill(pid, 0)).toThrow()
          expect(await stagingFiles(root)).toEqual([])
          expect(await readdir(join(root, 'downloads'))).toEqual([])
          expect(await calls(root)).not.toContain('buddy|')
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

test('an incompatible existing Pantry is rejected before downloading or creating a new project', async () => {
  await fixture(async (root, project, env) => {
    await pantry(root, '0.0.1')
    const result = await shell(join(project, '..'), env, ['--yes', 'new-project'])
    expect(result.code).not.toBe(0)
    expect(await calls(root)).toBe('pantry|--version\n')
    expect(await readdir(join(root, 'downloads'))).toEqual([])
    expect(await readdir(root)).not.toContain('new-project')
  })
})

import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

// The tests here spawn the real launcher, which forks shells, watchdogs and
// timers, under a 10 s spawn timeout (see start()). bun's 5 s default would
// fail a slow runner before the launcher's own deadline could.
const LAUNCHER_TIMEOUT_MS = 20_000
function launcherTest(name: string, fn: () => Promise<void> | void): void {
  test(name, fn, LAUNCHER_TIMEOUT_MS)
}

const launcher = resolve(import.meta.dir, '../../../../../buddy')
const fixtureVersion = '9.8.7'
type Shape = 'source' | 'node_modules' | 'pantry'

async function executable(file: string, source: string, interpreter = '/bin/sh') {
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, `#!${interpreter}\n${source}\n`, { mode: 0o755 })
}

async function fixture(run: (root: string, project: string, env: Record<string, string>) => Promise<void>, shape: Shape = 'node_modules') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'stacks-direct-buddy-')))
  const project = join(root, 'project')
  try {
    for (const directory of ['bin', 'home', 'scratch', 'project'])
      await mkdir(join(root, directory))
    const entry = shape === 'source' ? 'storage/framework/core/buddy/src/cli.ts' : `${shape}/@stacksjs/buddy/dist/cli.js`
    await mkdir(dirname(join(project, entry)), { recursive: true })
    await writeFile(join(project, entry), '// Authored CLI existence boundary. No JavaScript runtime or dependencies are installed.\n')
    await copyFile(launcher, join(project, 'buddy'))
    const env = { PATH: join(root, 'bin'), HOME: join(root, 'home'), TMPDIR: join(root, 'scratch'), CALLS: join(root, 'calls'), SLEEPS: join(root, 'sleeps'), WATCHDOGS: join(root, 'watchdogs'), PANTRY_VERSION: fixtureVersion }
    for (const name of ['dirname', 'rm', 'sh', 'ls', 'env', 'cat', 'mktemp', 'mkdir', 'cp']) {
      // Prefer real OS binaries over Pantry coreutils shims, whose relative wrapper paths break when symlinked into a minimal PATH.
      const command = Bun.which(name, { PATH: '/usr/bin:/bin' }) ?? Bun.which(name)
      if (!command) throw new Error(`The direct launcher fixture requires ${name}`)
      await symlink(command, join(root, 'bin', name))
    }
    // Record actual watchdog process identities; execute the native sleep.
    await executable(join(root, 'bin/sleep'), 'printf "%s\\n" "$$" >> "$SLEEPS"; printf "%s\\n" "$PPID" >> "$WATCHDOGS"; exec /bin/sleep "$@"')
    await run(root, project, env)
  }
  finally { await rm(root, { recursive: true, force: true }) }
}

async function pantry(file: string, version = fixtureVersion, status = 0) {
  await executable(file, `printf 'pantry|%s|%s\\n' "$PWD" "$*" >> "$CALLS"
if [ "$1" = --version ]; then printf '%s\\n' 'pantry ${version} (fixture)'; exit ${status}; fi
printf 'guarded dependency install reached\\n' >&2
exit 93`)
}

async function calls(root: string) { return readFile(join(root, 'calls'), 'utf8').catch(() => '') }

function start(project: string, env: Record<string, string>, args: string[] = [], cwd = project, interpreter = '/bin/sh') {
  return Bun.spawn([interpreter, join(project, 'buddy'), ...args], { cwd, env, detached: true, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 10_000 })
}

async function dispose(child: ReturnType<typeof start>) {
  try { process.kill(-child.pid, 'SIGKILL') }
  catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error }
  await child.exited
}

async function shell(project: string, env: Record<string, string>, args: string[] = [], cwd = project) {
  const child = start(project, env, args, cwd)
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    // Capture liveness before the fixture's defensive process-group disposal.
    const processes = (await Promise.all(['SLEEPS', 'WATCHDOGS', 'OWNED_PID'].map(async (kind) => {
      const file = env[kind]
      const text = file ? await readFile(file, 'utf8').catch(() => '') : ''
      if (!text) return []
      const pids = acknowledgedPids(text, 'journal')
      if (!pids) throw new Error(`Incomplete PID readiness journal: ${file}`)
      return pids.map(pid => ({ kind, pid, alive: alive(pid) }))
    }))).flat()
    return { code, stdout, stderr, processes }
  }
  finally { await dispose(child) }
}

function alive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`Invalid PID for process liveness: ${pid}`)
  try { process.kill(pid, 0); return true }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false
    throw error
  }
}

function acknowledgedPids(text: string, fields: number | 'journal') {
  if (!text.endsWith('\n')) return undefined
  const values = text.slice(0, -1).split('\n')
  if (values.some(value => !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 1))
    throw new Error('Invalid PID readiness ACK')
  if (fields === 'journal' || values.length === fields) return values.map(Number)
  if (values.length > fields) throw new Error('Unexpected PID fields in readiness ACK')
  return undefined
}

async function ready(file: string, fields: number | 'journal' = 1) {
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    const text = await readFile(file, 'utf8').catch(() => '')
    const pids = acknowledgedPids(text, fields)
    if (pids) return pids
    await Bun.sleep(10)
  }
  throw new Error(`The actual owned process never acknowledged readiness: ${file}`)
}

async function expectTimersReaped(env: Record<string, string>) {
  for (const file of [env.SLEEPS!, env.WATCHDOGS!]) {
    const pids = acknowledgedPids(await readFile(file, 'utf8'), 'journal')
    if (!pids) throw new Error(`Incomplete PID readiness journal: ${file}`)
    expect(pids.length).toBeGreaterThan(0)
    expect(pids.every(pid => Number.isSafeInteger(pid) && pid > 1 && !alive(pid))).toBe(true)
  }
}

// Framing-only controls. These sample values are never signalled or used as
// evidence that an actual process has terminated.
for (const [label, contents] of [['partial', '123\n'], ['unterminated', '123\n456'], ['zero', '123\n0\n'], ['negative', '123\n-2\n'], ['junk', '123\nnot-a-pid\n'], ['unsafe', '123\n9007199254740992\n'], ['extra', '123\n456\n789\n']] as const) {
  launcherTest(`the ${label} two-process readiness ACK cannot authorize a cleanup claim`, async () => {
    await fixture(async (root) => {
      const file = join(root, 'ack')
      await writeFile(file, contents)
      await expect(ready(file, 2)).rejects.toThrow('readiness')
    })
  })
}

launcherTest('a complete two-process readiness ACK preserves both PID fields', async () => {
  await fixture(async (root) => {
    const file = join(root, 'ack')
    await writeFile(file, '123\n456\n')
    expect(await ready(file, 2)).toEqual([123, 456])
  })
})

for (const pid of [Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
  launcherTest(`invalid PID ${pid} is rejected instead of being called a terminated process`, () => {
    expect(() => alive(pid)).toThrow('PID')
  })
}

for (const shape of ['source', 'node_modules', 'pantry'] as const) {
  launcherTest(`the whole ${shape} launcher refuses old bare Pantry before provisioning`, async () => {
    await fixture(async (root, project, env) => {
      await pantry(join(root, 'bin/pantry'), '0.0.1')
      await pantry(join(root, 'unrelated'), fixtureVersion)
      const before = await readFile(join(root, 'bin/pantry'))
      const result = await shell(project, { ...env, PANTRY_BIN: join(root, 'unrelated') })
      expect(result.code).not.toBe(0)
      expect(await calls(root)).toBe(`pantry|${project}|--version\n`)
      expect(result.stderr).toContain(fixtureVersion)
      expect(await readFile(join(root, 'bin/pantry'))).toEqual(before)
      expect(await readdir(join(root, 'home'))).toEqual([])
      expect(await readdir(join(root, 'scratch'))).toEqual([])
    }, shape)
  })
}

for (const state of ['broken', 'malformed', 'older', 'next-minor', 'interpreter'] as const) {
  launcherTest(`a ${state} existing Pantry refuses before dependency install or acquisition`, async () => {
    await fixture(async (root, project, env) => {
      await pantry(join(root, 'bin/pantry'), state === 'malformed' ? 'unknown' : state === 'older' ? '9.8.6' : state === 'next-minor' ? '9.9.0' : fixtureVersion, state === 'broken' ? 42 : 0)
      if (state === 'interpreter') await writeFile(join(root, 'bin/pantry'), '#!/no-such-pantry-interpreter\n')
      await executable(join(project, 'storage/framework/scripts/pantry-install'), 'printf "unexpected acquisition\\n" >> "$CALLS"; exit 94')
      const result = await shell(project, env)
      expect(result.code).not.toBe(0)
      expect(await calls(root)).not.toContain('install')
      expect(await calls(root)).not.toContain('acquisition')
      expect(result.stderr).toContain(fixtureVersion)
      expect(await readdir(join(root, 'home'))).toEqual([])
      expect(await readdir(join(root, 'scratch'))).toEqual([])
    })
  })
}

launcherTest('a matching bare CLI reaches the guarded installer and reaps its finished watchdogs', async () => {
  await fixture(async (root, project, env) => {
    await pantry(join(root, 'bin/pantry'))
    const result = await shell(project, env)
    expect(result.code).not.toBe(0)
    expect(await calls(root)).toBe(`pantry|${project}|--version\npantry|${project}|install\n`)
    expect(result.stderr).toContain('guarded dependency install reached')
    expect(result.processes.every(process => !process.alive)).toBe(true)
    expect(await readdir(join(root, 'scratch'))).toEqual([])
  })
})

for (const interpreter of ['/bin/sh', ...(existsSync('/bin/dash') ? ['/bin/dash'] : [])]) {
  launcherTest(`an immediate ${interpreter} bad-interpreter exit settles even when the owned startup timer ignores TERM`, async () => {
    await fixture(async (root, project, env) => {
      const release = join(root, 'release')
      const broken = join(root, 'missing-interpreter')
      const ownedPid = join(root, 'owned-pid')
      const timerReady = join(root, 'timer-ready')
      const commandStatus = join(root, 'command-status')
      const mkfifo = Bun.which('mkfifo', { PATH: '/usr/bin:/bin' }) ?? Bun.which('mkfifo')
      if (!mkfifo) throw new Error('The process boundary fixture requires native mkfifo')
      expect(Bun.spawnSync([mkfifo, release]).exitCode).toBe(0)
      await executable(broken, '')
      await writeFile(broken, '#!/no-such-pantry-interpreter\n')
      // Independent native control: do not infer the expected status from the
      // launcher or held command, and do not assume all shells use126.
      const control = Bun.spawnSync([interpreter, '-c', '"$1"; exit "$?"', 'native-status-control', broken], { cwd: project, env, stdout: 'pipe', stderr: 'pipe', timeout: 3000 })
      expect([126, 127]).toContain(control.exitCode)
      expect(control.stderr.toString()).toContain(broken)
      // Only the authored command is held, until the OS timer acknowledges its
      // real PID. Forward the native bad-interpreter status without replacing it.
      await executable(join(root, 'bin/pantry'), 'printf "%s\\n" "$$" > "$OWNED_PID"; IFS= read -r token < "$RELEASE_FIFO"; "$BROKEN"; actual_status=$?; printf "%s\\n" "$actual_status" > "$COMMAND_STATUS"; exit "$actual_status"', interpreter)
      await executable(join(root, 'bin/sleep'), 'trap "" TERM; printf "%s\\n" "$$" "$PPID" > "$TIMER_READY"; exec /bin/sleep "$@"', interpreter)
      const child = start(project, { ...env, OWNED_PID: ownedPid, RELEASE_FIFO: release, BROKEN: broken, TIMER_READY: timerReady, COMMAND_STATUS: commandStatus }, [], project, interpreter)
      let deadline: ReturnType<typeof setTimeout> | undefined
      try {
        const result = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
        const [command] = await ready(ownedPid)
        const [timer, watchdog] = await ready(timerReady, 2)
      expect(new Set([command, timer, watchdog]).size).toBe(3)
        await writeFile(release, 'release\n')
        const [nativeStatus] = await ready(commandStatus)
        expect(nativeStatus).toBe(control.exitCode)
        const expired = Promise.withResolvers<never>()
        deadline = setTimeout(() => {
          const snapshot = Bun.spawnSync(['/bin/ps', '-o', 'pid,ppid,pgid,state,wchan,command', '-p', [command, timer, watchdog].join(',')], { stdout: 'pipe', stderr: 'pipe' })
          expired.reject(new Error(`The actual bad-interpreter command did not settle within the 3s observation bound. ${JSON.stringify({ nativeStatus, command, timer, watchdog, commandAlive: alive(command!), timerAlive: alive(timer!), watchdogAlive: alive(watchdog!), processes: snapshot.stdout.toString() })}`))
        }, 3000)
        const [code, , stderr] = await Promise.race([result, expired.promise])
        expect(code).not.toBe(0)
        expect(stderr).toContain(fixtureVersion)
        expect(stderr).toContain(`exit ${control.exitCode}`)
        expect(alive(command!)).toBe(false)
        expect(alive(timer!)).toBe(false)
        expect(alive(watchdog!)).toBe(false)
        expect(await readdir(join(root, 'scratch'))).toEqual([])
      }
      finally {
        if (deadline !== undefined) clearTimeout(deadline)
        await dispose(child)
      }
    })
  })
}

launcherTest('the default cohort comes from the existing installer pin rather than the host CLI', async () => {
  await fixture(async (root, project, env) => {
    const installer = await readFile(resolve(launcher, '../storage/framework/scripts/pantry-install'), 'utf8')
    const pinned = installer.match(/PANTRY_VERSION:-([0-9.]+)/)?.[1]
    expect(pinned).toBeDefined()
    await pantry(join(root, 'bin/pantry'), pinned)
    const childEnv = { ...env }
    delete childEnv.PANTRY_VERSION
    const result = await shell(project, childEnv)
    expect(await calls(root)).toBe(`pantry|${project}|--version\npantry|${project}|install\n`)
    expect(result.stderr).toContain('guarded dependency install reached')
  })
})

launcherTest('relative PATH selection and version checks preserve the original invocation cwd', async () => {
  await fixture(async (root, project, env) => {
    const cwd = join(project, 'nested')
    await pantry(join(cwd, 'bin/pantry'))
    await pantry(join(project, 'bin/pantry'), '0.0.1')
    const result = await shell(project, { ...env, PATH: `bin:${env.PATH}` }, [], cwd)
    expect(await calls(root)).toBe(`pantry|${cwd}|--version\npantry|${cwd}|install\n`)
    expect(result.stderr).toContain('guarded dependency install reached')
    expect(await readdir(join(root, 'scratch'))).toEqual([])
  })
})

for (const state of ['failure', 'created-failure', 'absent', 'wrong', 'good'] as const) {
  launcherTest(`missing Pantry acquisition ${state} requires installer status and fresh actual identity`, async () => {
    await fixture(async (root, project, env) => {
      const payload = join(root, 'payload')
      await pantry(payload, state === 'wrong' ? '0.0.1' : fixtureVersion)
      const creates = state !== 'failure' && state !== 'absent'
      await executable(join(project, 'storage/framework/scripts/pantry-install'), `printf 'installer\\n' >> "$CALLS"
${creates ? 'mkdir -p "$HOME/.local/bin"; cp "$PAYLOAD" "$HOME/.local/bin/pantry"' : ':'}
exit ${state === 'failure' || state === 'created-failure' ? 42 : 0}`)
      const result = await shell(project, { ...env, PAYLOAD: payload })
      expect(result.code).not.toBe(0)
      const actual = await calls(root)
      expect(actual.startsWith('installer\n')).toBe(true)
      if (state === 'good') {
        expect(actual).toBe(`installer\npantry|${project}|--version\npantry|${project}|install\n`)
        expect(result.stderr).toContain('guarded dependency install reached')
      }
      else {
        expect(actual).not.toContain('|install')
        if (state === 'wrong') expect(actual).toContain('|--version')
      }
      expect(await readdir(join(root, 'scratch'))).toEqual([])
    })
  })
}

launcherTest('a package app with no Pantry or local installer refuses without adding an acquisition fallback', async () => {
  await fixture(async (root, project, env) => {
    await executable(join(root, 'bin/curl'), 'printf "unexpected download\\n" >> "$CALLS"; exit 97')
    const result = await shell(project, env)
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('Pantry installer not found')
    expect(await calls(root)).toBe('')
    expect(await readdir(join(root, 'home'))).toEqual([])
  })
})

async function bun(file: string) {
  await executable(file, 'if [ "$1" = --version ]; then printf "1.4.4\\n"; exit 0; fi; printf "%s\\000" "$@" > "$ARGS"; exit 91')
}

for (const location of ['local', 'PATH'] as const) {
  for (const shape of ['source', 'node_modules', 'pantry'] as const) {
    launcherTest(`${shape} CLI with ${location} Bun skips Pantry and preserves literal argument boundaries`, async () => {
      await fixture(async (root, project, env) => {
        await bun(location === 'local' ? join(project, 'pantry/.bin/bun') : join(root, 'bin/bun'))
        await pantry(join(root, 'bin/pantry'), '0.0.1')
        const args = ['about', 'two words', '*', '$(touch should-not-exist)', "quote'arg", '; exit 0', '--flag']
        const output = join(root, 'args')
        const result = await shell(project, { ...env, ARGS: output }, args)
        expect(result.code).toBe(91)
        const entry = shape === 'source' ? 'storage/framework/core/buddy/src/cli.ts' : `${shape}/@stacksjs/buddy/dist/cli.js`
        expect((await readFile(output, 'utf8')).split('\0')).toEqual([join(project, entry), ...args, ''])
        expect(await calls(root)).toBe('')
        expect(await readdir(join(root, 'home'))).toEqual([])
        expect(await readdir(join(root, 'scratch'))).toEqual([])
      }, shape)
    })
  }
}

launcherTest('forced provisioning can fall back to existing Bun after refusing a mismatched Pantry', async () => {
  await fixture(async (root, project, env) => {
    await bun(join(root, 'bin/bun'))
    await pantry(join(root, 'bin/pantry'), '0.0.1')
    const result = await shell(project, { ...env, STACKS_FORCE_PANTRY: '1', ARGS: join(root, 'args') }, ['about'])
    expect(result.code).toBe(91)
    expect(await calls(root)).toBe(`pantry|${project}|--version\n`)
    expect(result.stderr).toContain('pantry bootstrap incomplete')
  })
})

type Phase = 'probe' | 'acquisition' | 'dependencies'
async function held(root: string, project: string, phase: Phase, ignoreTerm = false) {
  const hold = `${ignoreTerm ? 'trap "" TERM;' : ''} printf '%s\\n' "$$" > "$OWNED_PID"; exec /bin/sleep 30`
  if (phase === 'acquisition')
    await executable(join(project, 'storage/framework/scripts/pantry-install'), hold)
  else
    await executable(join(root, 'bin/pantry'), phase === 'probe' ? hold : `if [ "$1" = --version ]; then printf 'pantry ${fixtureVersion} (fixture)\\n'; exit 0; fi; ${hold}`)
}

for (const phase of ['probe', 'acquisition', 'dependencies'] as const) {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    launcherTest(`${signal} during ${phase} reaps the actual command and watchdog before launcher exit`, async () => {
      await fixture(async (root, project, env) => {
        const pid = join(root, 'owned-pid')
        await held(root, project, phase)
        const child = start(project, { ...env, OWNED_PID: pid })
        try {
          const [owned] = await ready(pid)
          await ready(env.WATCHDOGS!, 'journal')
          child.kill(signal)
          await child.exited
          expect(alive(owned!)).toBe(false)
          await expectTimersReaped(env)
          expect(await readdir(join(root, 'scratch'))).toEqual([])
        }
        finally { await dispose(child) }
      })
    })
  }
}

for (const phase of ['probe', 'acquisition', 'dependencies'] as const) {
  launcherTest(`a bounded ${phase} timeout reaps its TERM-ignoring owned command`, async () => {
    await fixture(async (root, project, env) => {
      const pid = join(root, 'owned-pid')
      await held(root, project, phase, true)
      const result = await shell(project, { ...env, OWNED_PID: pid, PANTRY_BOOTSTRAP_TIMEOUT_SECONDS: '1', PANTRY_DEPENDENCIES_TIMEOUT_SECONDS: '1' })
      const [owned] = await ready(pid)
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('timed out after 1s')
      expect(result.processes).toContainEqual({ kind: 'OWNED_PID', pid: owned!, alive: false })
      expect(result.processes.some(process => process.kind === 'SLEEPS')).toBe(true)
      expect(result.processes.some(process => process.kind === 'WATCHDOGS')).toBe(true)
      expect(result.processes.every(process => Number.isSafeInteger(process.pid) && process.pid > 1 && !process.alive)).toBe(true)
      expect(await readdir(join(root, 'scratch'))).toEqual([])
    })
  })
}

/**
 * Every entry point that runs application code registers the application's
 * listeners before that code runs: an application command run through buddy
 * or through the application's own binary, and a job taken by the queue
 * worker. (The scheduler's entry is exercised the same way in
 * actions/tests/entry-listener-boot.test.ts.)
 *
 * Application commands did not. Buddy booted the application only when argv[0]
 * matched the name of a command it had just loaded, and clapp names
 * `maps:publish` `publish`, in the `maps` namespace: no namespaced command
 * ever matched. MapsHQ's `buddy maps:publish` took a release live, dispatched
 * `release:activated`, and the emitter warned that nothing handled it - no
 * changelog entry, no edge-cache purge. The application's own binary
 * (custom-cli.ts) never booted at all.
 *
 * Each test spawns the real entry in a fixture application whose
 * app/Listeners/EntryProbe.ts declares `listensTo: 'entry-probe:fired'`, as
 * MapsHQ's listeners do, and dispatches that event from application code.
 */

import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'

const buddySrc = resolve(import.meta.dir, '../src')
// By path: a file in a temporary directory cannot resolve the bare specifier.
// The same module the framework loads, so the same emitter.
const EVENTS = resolve(import.meta.dir, '../../events/src/index.ts')
const repoRoot = resolve(import.meta.dir, '../../../../..')

const WARNING = 'never registered the application\'s listeners'

/**
 * The whole of what the probe command writes to stdout. Booting the
 * application before a command must add nothing to it: MapsHQ's
 * `buddy maps:golden --json` stopped parsing when the listener boot's
 * "[events] registered 39 listeners" went to stdout ahead of the JSON.
 */
const JSON_OUTPUT = JSON.stringify({ probe: 'entry-probe:fire' })

/**
 * How long a cold `bun` may take to boot the CLI and the application from
 * source. A fresh CI runner transpiles the framework's whole import graph
 * first; the wait ends as soon as the delivery settles, so a generous ceiling
 * costs nothing on a warm machine.
 */
const BOOT_DEADLINE_MS = 150_000

interface Fixture {
  root: string
  /** One line per delivery the listener received. */
  marker: string
  /** Written once the dispatch has settled: every listener has run. */
  settled: string
  dbPath: string
}

/**
 * The code that dispatches, as application code does, with `from` a source
 * expression for the payload's `from`. `dispatchAsync` settles once every
 * listener has run, so `settled` marks the moment the delivery count is final.
 */
function dispatchFrom(from: string, settled: string): string {
  return [
    `const { dispatchAsync } = await import(${JSON.stringify(EVENTS)})`,
    `    const results = await dispatchAsync('entry-probe:fired', { from: ${from} })`,
    `    writeFileSync(${JSON.stringify(settled)}, String(results.length))`,
  ].join('\n')
}

function fixtureApp(): Fixture {
  // Not under a directory named `storage`: path.projectPath() walks up out of
  // one, which would resolve this fixture's app/ to somewhere else entirely.
  const root = mkdtempSync(join(tmpdir(), 'stacks-app-listener-boot-'))
  const marker = join(root, 'fired.log')
  const settled = join(root, 'settled.log')
  const frameworkDir = join(root, 'storage', 'framework')
  for (const dir of ['app/Commands', 'app/Jobs', 'app/Listeners', 'database'])
    mkdirSync(join(root, dir), { recursive: true })
  mkdirSync(frameworkDir, { recursive: true })

  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app-listener-boot-fixture', private: true, dependencies: { stacks: '^0.75.0' } }))
  symlinkSync(join(repoRoot, 'node_modules'), join(root, 'node_modules'))
  symlinkSync(join(repoRoot, 'config'), join(root, 'config'))
  symlinkSync(join(repoRoot, 'storage', 'framework', 'core'), join(frameworkDir, 'core'))
  symlinkSync(join(repoRoot, 'storage', 'framework', 'defaults'), join(frameworkDir, 'defaults'))

  // An event map that names no listener for this event, as MapsHQ's does for
  // `release:activated`: the listener file declares what it listens to.
  writeFileSync(join(root, 'app', 'Events.ts'), `export default { 'entry-probe:fired': [] }\n`)
  writeFileSync(join(root, 'app', 'Listeners', 'EntryProbe.ts'), [
    `import { appendFileSync } from 'node:fs'`,
    `export default {`,
    `  listensTo: 'entry-probe:fired',`,
    `  handle(payload: unknown) {`,
    `    appendFileSync(${JSON.stringify(marker)}, JSON.stringify(payload) + '\\n')`,
    `  },`,
    `}`,
    ``,
  ].join('\n'))

  // Namespaced, as nearly every application command is.
  writeFileSync(join(root, 'app', 'Commands', 'EntryProbe.ts'), [
    `import { writeFileSync } from 'node:fs'`,
    `export default (cli) => {`,
    `  cli.command('entry-probe:fire', 'Dispatch the probe event').option('--from <who>', 'Who dispatches').action(async (options) => {`,
    // What a \`--json\` command prints: its stdout is the document and nothing
    // else. Written first, so everything the boot said before it is on the
    // stdout the test reads by the time the dispatch settles.
    `    process.stdout.write(${JSON.stringify(`${JSON_OUTPUT}\n`)})`,
    `    ${dispatchFrom('options.from', settled)}`,
    `  })`,
    `}`,
    ``,
  ].join('\n'))

  writeFileSync(join(root, 'app', 'Jobs', 'EntryProbeJob.ts'), [
    `import { writeFileSync } from 'node:fs'`,
    `export default {`,
    `  name: 'EntryProbeJob',`,
    `  queue: 'entry-probe',`,
    `  async handle() {`,
    `    ${dispatchFrom(JSON.stringify('queue worker'), settled)}`,
    `  },`,
    `}`,
    ``,
  ].join('\n'))

  const dbPath = join(root, 'database', 'stacks.sqlite')
  const sqlite = new Database(dbPath)
  sqlite.exec(`
    CREATE TABLE jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, queue TEXT NOT NULL, payload TEXT NOT NULL, attempts INTEGER DEFAULT 0, reserved_at INTEGER, available_at INTEGER NOT NULL, created_at TEXT, updated_at TEXT);
    CREATE TABLE failed_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, connection TEXT, queue TEXT, payload TEXT, exception TEXT, attempts INTEGER, max_attempts INTEGER, duration_ms INTEGER, failed_at TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE queue_circuit_state (queue_name TEXT PRIMARY KEY, failure_count INTEGER DEFAULT 0, success_count INTEGER DEFAULT 0, window_start TEXT, paused_at TEXT, resume_at TEXT);
  `)
  sqlite
    .query('INSERT INTO jobs (queue, payload, attempts, available_at) VALUES (?, ?, 0, ?)')
    .run('entry-probe', JSON.stringify({ envelopeVersion: 1, jobName: 'EntryProbeJob', payload: {}, options: { queue: 'entry-probe' } }), Math.floor(Date.now() / 1000) - 5)
  sqlite.close()

  return { root, marker, settled, dbPath }
}

/**
 * Resolve once `check` holds or the child exits, whichever is first. Exiting
 * early is a failure worth reporting at once, not after the deadline.
 */
async function waitFor(check: () => boolean, exited: Promise<number>, timeoutMs: number): Promise<'ready' | 'exited' | 'timeout'> {
  let done: 'exited' | undefined
  void exited.then(() => { done = 'exited' })
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check())
      return 'ready'
    if (done)
      return check() ? 'ready' : done
    await Bun.sleep(50)
  }
  return check() ? 'ready' : 'timeout'
}

/**
 * Spawn `argv` in the fixture and require exactly one delivery of the probe
 * event, from `from`, with no warning that the process never booted.
 */
async function expectOneDelivery(argv: string[], from: string, options: { stdoutIsJson?: boolean } = {}): Promise<void> {
  const { root, marker, settled, dbPath } = fixtureApp()
  const started = Date.now()
  const child = Bun.spawn(argv, {
    cwd: root,
    env: {
      ...process.env,
      APP_ENV: 'test',
      APP_KEY: 'base64:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      DB_CONNECTION: 'sqlite',
      DB_DATABASE_PATH: dbPath,
      QUEUE_DRIVER: 'database',
      STACKS_ORM_EVENT_ERRORS: 'swallow',
      STACKS_QUEUE_SHUTDOWN_GRACE_MS: '2000',
      NODE_PATH: join(repoRoot, 'node_modules'),
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  // Drained from the start: a child that fills an unread pipe blocks on its
  // next write and never reaches the dispatch, and what it said before a
  // failure is the only clue to why.
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])

  try {
    const outcome = await waitFor(() => existsSync(settled), child.exited, BOOT_DEADLINE_MS)
    // The warning is written once the event map has been read, after the
    // dispatch it is about: give it the moment it needs before stopping.
    await Bun.sleep(250)
    child.kill('SIGTERM')
    const [stdout, stderr] = await output
    const report = `after ${Date.now() - started} ms (${outcome}, exit ${child.exitCode ?? child.signalCode}).\nsettled: ${existsSync(settled) ? readFileSync(settled, 'utf8') : '<none>'}\nstdout:\n${stdout}\nstderr:\n${stderr}`

    expect(outcome, `the dispatch never settled ${report}`).toBe('ready')
    expect(existsSync(marker), `the listener never ran ${report}`).toBe(true)
    expect(readFileSync(marker, 'utf8').trim().split('\n'), report).toEqual([JSON.stringify({ from })])
    expect(readFileSync(settled, 'utf8'), report).toBe('1')
    expect(`${stdout}\n${stderr}`).not.toContain(WARNING)
    if (options.stdoutIsJson)
      expect(stdout, `the command's stdout is not just its JSON ${report}`).toBe(`${JSON_OUTPUT}\n`)
  }
  finally {
    if (child.exitCode === null) {
      child.kill('SIGKILL')
      await child.exited
    }
    rmSync(root, { recursive: true, force: true })
  }
}

describe('an application command registers the application\'s listeners', () => {
  test('through buddy: a namespaced command\'s event reaches the listener that declares it, once', async () => {
    await expectOneDelivery([process.execPath, join(buddySrc, 'cli.ts'), 'entry-probe:fire', '--from', 'buddy'], 'buddy', { stdoutIsJson: true })
  }, BOOT_DEADLINE_MS + 30_000)

  test('through the application\'s own binary (custom-cli.ts)', async () => {
    await expectOneDelivery([process.execPath, join(buddySrc, 'custom-cli.ts'), 'entry-probe:fire', '--from', 'custom-cli'], 'custom-cli', { stdoutIsJson: true })
  }, BOOT_DEADLINE_MS + 30_000)
})

describe('the queue worker registers the application\'s listeners', () => {
  test('an event a job dispatches reaches the listener that declares it, once', async () => {
    await expectOneDelivery([process.execPath, join(buddySrc, 'cli.ts'), 'queue:work', '--queue', 'entry-probe'], 'queue worker')
  }, BOOT_DEADLINE_MS + 30_000)
})

/**
 * The long-running entry points register the application's listeners.
 *
 * Only the HTTP server used to. The scheduler (`buddy schedule:run`, which runs
 * actions/src/schedule/run.ts) and the queue worker (`buddy queue:work`, which
 * runs actions/src/queue/work.ts) went straight to application code, so every
 * event dispatched there reached an emitter with nothing on it. StatusHQ opens
 * and resolves incidents from a scheduled job and routes `incident:created` to
 * its notifier in app/Events.ts: for as long as that was true, no incident
 * notified anyone, and nothing logged a word about it.
 *
 * The scheduler is exercised for real: its entry file is spawned in a fixture
 * application whose app/Scheduler.ts dispatches an event, and the listener
 * app/Events.ts maps to it has to receive that event exactly once.
 */

import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const SRC = resolve(import.meta.dir, '../src')
const EVENTS = resolve(import.meta.dir, '../../events/src/index.ts')

function fixtureApp(): { root: string, marker: string, settled: string } {
  // Not under a directory named `storage`: path.projectPath() walks up out of
  // one, which would resolve this fixture's app/ to somewhere else entirely.
  const root = mkdtempSync(join(tmpdir(), 'stacks-entry-boot-'))
  const marker = join(root, 'fired.log')
  const settled = join(root, 'settled.log')
  mkdirSync(join(root, 'app', 'Listeners'), { recursive: true })

  writeFileSync(join(root, 'app', 'Events.ts'), `export default { 'entry-probe:fired': ['EntryProbe'] }\n`)
  writeFileSync(join(root, 'app', 'Listeners', 'EntryProbe.ts'), [
    `import { appendFileSync } from 'node:fs'`,
    `export default {`,
    `  handle(payload: unknown) {`,
    `    appendFileSync(${JSON.stringify(marker)}, JSON.stringify(payload) + '\\n')`,
    `  },`,
    `}`,
    ``,
  ].join('\n'))
  // runScheduler() calls this default export once at startup, as a real
  // app/Scheduler.ts is called to declare its schedule. Dispatching from it is
  // what a scheduled job's model save does. dispatchAsync settles once every
  // listener has run, so `settled` marks the moment the delivery count is
  // final: no sleep is needed to wait out a second delivery.
  writeFileSync(join(root, 'app', 'Scheduler.ts'), [
    `import { writeFileSync } from 'node:fs'`,
    `export default function () {`,
    `  void import(${JSON.stringify(EVENTS)})`,
    `    .then(({ dispatchAsync }) => dispatchAsync('entry-probe:fired', { from: 'scheduler' }))`,
    `    .then(results => writeFileSync(${JSON.stringify(settled)}, String(results.length)))`,
    `    .catch(error => writeFileSync(${JSON.stringify(settled)}, 'error: ' + String(error?.stack ?? error)))`,
    `}`,
    ``,
  ].join('\n'))

  return { root, marker, settled }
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
 * How long a cold `bun` process may take to boot the scheduler from source.
 * A fresh CI runner has no transpiler cache, so the child transpiles the
 * framework's whole import graph before it can run a line of the app. With
 * the cache off and the disk busy that took 25 s on a fast laptop, against
 * 0.4 s warm, and CI ran out the 45 s this used to allow with the child still
 * silent. The wait ends as soon as the delivery settles, so a generous
 * ceiling costs nothing when the machine is fast.
 */
const BOOT_DEADLINE_MS = 150_000

describe('the scheduler entry registers the application\'s listeners', () => {
  test('an event dispatched in the scheduler process reaches the listener app/Events.ts maps it to, once', async () => {
    const { root, marker, settled } = fixtureApp()
    const started = Date.now()
    const child = Bun.spawn([process.execPath, join(SRC, 'schedule', 'run.ts')], {
      cwd: root,
      env: { ...process.env, APP_ENV: 'test', STACKS_ORM_EVENT_ERRORS: 'swallow' },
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
      child.kill()
      const [stdout, stderr] = await output
      const report = `after ${Date.now() - started} ms (${outcome}, exit ${child.exitCode ?? child.signalCode}).\nsettled: ${existsSync(settled) ? readFileSync(settled, 'utf8') : '<none>'}\nstdout:\n${stdout}\nstderr:\n${stderr}`

      expect(outcome, `the dispatch never settled ${report}`).toBe('ready')
      expect(readFileSync(settled, 'utf8'), report).toBe('1')
      expect(existsSync(marker), `the listener never ran ${report}`).toBe(true)
      expect(readFileSync(marker, 'utf8').trim().split('\n')).toEqual([JSON.stringify({ from: 'scheduler' })])
      expect(`${stdout}\n${stderr}`).not.toContain('never registered the application\'s listeners')
    }
    finally {
      child.kill()
      rmSync(root, { recursive: true, force: true })
    }
  }, BOOT_DEADLINE_MS + 30_000)
})

describe('the queue worker entry registers the application\'s listeners', () => {
  // Pinned at the source here: the same call the scheduler test above proves
  // sufficient, made before the first job can be taken. A job pulled from a
  // real (SQLite) queue backend by `buddy queue:work` dispatches an event in
  // buddy/tests/app-listener-boot.test.ts, which proves it end to end.
  test('work.ts boots the application before it starts taking jobs', () => {
    const source = readFileSync(join(SRC, 'queue', 'work.ts'), 'utf8')
    const boot = source.indexOf('await injectGlobalAutoImports()')
    const start = source.indexOf('await startProcessor(')

    expect(boot).toBeGreaterThan(-1)
    expect(start).toBeGreaterThan(-1)
    expect(boot).toBeLessThan(start)
  })
})

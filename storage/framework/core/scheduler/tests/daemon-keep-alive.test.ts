import { describe, expect, it } from 'bun:test'
import { fileURLToPath } from 'node:url'

// `buddy schedule:run` is a daemon, and the scheduler's timers are unref'd so
// that merely importing it never holds a process open. In v0.75.803 that left
// the daemon with nothing holding it: it registered its tasks and exited 0,
// and systemd restarted it every few seconds while no task ever fired. These
// run real processes, because "is the event loop still alive" is not
// something a test inside this process can observe.

const keepAlive = fileURLToPath(new URL('../src/keep-alive.ts', import.meta.url))

async function exitsWithin(script: string, ms: number): Promise<boolean> {
  const child = Bun.spawn(['bun', '-e', script], { stdout: 'ignore', stderr: 'pipe' })
  const exited = await Promise.race([
    child.exited.then(() => true),
    Bun.sleep(ms).then(() => false),
  ])
  if (!exited)
    child.kill('SIGKILL')
  await child.exited
  return exited
}

describe('the scheduler daemon stays up', () => {
  it('an unref\'d timer, like the scheduler\'s own, does not hold a process', async () => {
    const script = `const t = setTimeout(() => {}, 60_000); t.unref()`
    expect(await exitsWithin(script, 5_000)).toBe(true)
  })

  it('holdSchedulerOpen keeps the process running', async () => {
    const script = `const { holdSchedulerOpen } = await import(${JSON.stringify(keepAlive)})
      const t = setTimeout(() => {}, 60_000); t.unref()
      holdSchedulerOpen()`
    expect(await exitsWithin(script, 1_500)).toBe(false)
  })

  it('letting the hold go lets the process end', async () => {
    const script = `const { holdSchedulerOpen } = await import(${JSON.stringify(keepAlive)})
      const release = holdSchedulerOpen()
      setTimeout(release, 50)`
    expect(await exitsWithin(script, 5_000)).toBe(true)
  })

  it('the schedule:run action holds itself open once its tasks are set', async () => {
    const action = await Bun.file(new URL('../../actions/src/schedule/run.ts', import.meta.url)).text()
    expect(action).toContain('holdSchedulerOpen()')
  })
})

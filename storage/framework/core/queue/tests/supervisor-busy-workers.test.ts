import type { SpawnWorkerContext, SupervisedWorkerHandle } from '../src/supervisor'
import { describe, expect, test } from 'bun:test'
import { computeBalancedProcesses, QueueSupervisor } from '../src/supervisor'

const config = { queues: ['mail'], minProcesses: 1, maxProcesses: 8, balance: 'auto' as const }

describe('scaling down around busy workers', () => {
  test('a worker running a job counts as needed', () => {
    const active = (current: number, jobs: number) => computeBalancedProcesses(
      [{ queue: 'mail', pending: 0, active: jobs }],
      { ...config, currentProcesses: { mail: current }, balanceMaxShift: 10 },
    )
    expect(active(4, 4)).toEqual({ mail: 4 })
    expect(active(4, 2)).toEqual({ mail: 2 })
    expect(active(4, 0)).toEqual({ mail: 1 })
    // Several jobs per worker never ask for more workers than there are.
    expect(active(2, 50)).toEqual({ mail: 2 })
  })

  function supervise(metrics: () => { pending: number, active: number }, busy: Set<string>) {
    const stopped: string[] = []
    let clock = 0
    const supervisor = new QueueSupervisor({
      ...config,
      balanceCooldownMs: 0,
      balanceMaxShift: 10,
      jobsPerProcess: 1,
      now: () => ++clock,
      getQueueMetrics: async () => [{ queue: 'mail', ...metrics() }],
      spawnWorker: (ctx: SpawnWorkerContext): SupervisedWorkerHandle => {
        let exited: ((code: number | null) => void) | undefined
        return {
          id: ctx.id,
          queue: ctx.queue,
          stop: () => { stopped.push(ctx.id); exited?.(0) },
          kill: () => {},
          getStats: () => ({ activeJobs: busy.has(ctx.id) ? 1 : 0 }),
          onExit: (callback) => { exited = callback },
        }
      },
    })
    return { supervisor, stopped }
  }

  test('the idle ones are stopped, whatever their age', async () => {
    let depth = { pending: 4, active: 0 }
    const busy = new Set<string>()
    const { supervisor, stopped } = supervise(() => depth, busy)
    await supervisor.start()
    const ids = supervisor.status().workers.map(worker => worker.id)
    expect(ids).toHaveLength(4)
    busy.add(ids[0]!).add(ids[2]!)
    depth = { pending: 0, active: 2 }
    await supervisor.tick()
    expect(stopped.sort()).toEqual([ids[1]!, ids[3]!].sort())
    await supervisor.terminate({ force: true })
  })

  test('a queue that cannot be read keeps its workers', async () => {
    let broken = false
    const { supervisor, stopped } = supervise(() => {
      if (broken) throw new Error('connection refused')
      return { pending: 3, active: 0 }
    }, new Set())
    await supervisor.start()
    broken = true
    await supervisor.tick()
    expect(stopped).toEqual([])
    expect(supervisor.status().totalProcesses).toBe(3)
    await supervisor.terminate({ force: true })
  })
})

test('a worker that exits cleanly is replaced on the next tick, not counted as a crash', async () => {
  const exits: Array<(code: number | null) => void> = []
  const events: string[] = []
  const supervisor = new QueueSupervisor({
    queues: ['mail'],
    minProcesses: 1,
    maxProcesses: 1,
    sleepMs: 0,
    crashBackoffMs: 60_000,
    getQueueMetrics: async () => [{ queue: 'mail', pending: 0, waitTimeSeconds: 0, active: 0 }],
    onEvent: event => events.push(event.type),
    spawnWorker: (ctx: SpawnWorkerContext): SupervisedWorkerHandle => ({
      id: ctx.id,
      queue: ctx.queue,
      stop: () => {},
      onExit: callback => exits.push(callback),
    }),
  })
  await supervisor.start()
  exits[0]!(0)
  expect(supervisor.status().totalProcesses).toBe(0)
  await supervisor.tick()
  expect(supervisor.status().totalProcesses).toBe(1)
  expect(supervisor.status().stats).toMatchObject({ crashed: 0, recycled: 1 })
  expect(events).not.toContain('worker:crashed')
  await supervisor.terminate({ force: true })
})

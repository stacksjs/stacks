import type { DispatchResult, FakeQueue, JobDispatchOptions } from '../src'
import { job, resolveQueueDriver } from '../src'

export function checkDispatchResultNarrowing(result: DispatchResult): void {
  if (result.status === 'skipped') {
    const reason: 'idempotency' | 'unique' = result.reason
    void reason
  }
  else {
    const noReason: undefined = result.reason
    void noReason
  }
}

export function checkReadonlyJobOptions(): void {
  const opts: JobDispatchOptions = {
    backoff: [5, 15, 60],
    middleware: [],
  }
  void opts
  void job('ExampleJob').backoff([10, 30] as const).middleware([] as const)
  void resolveQueueDriver('redis', 'production')
}

export function checkFakeQueueNarrowing(fake: FakeQueue): void {
  fake.assertDispatched('ExampleJob')
  fake.assertDispatched('AdHocTestJob', j => Boolean(j.name))
  fake.assertDispatched('AdHocTestJob', j => j.data.userId === 1)
  fake.assertNotDispatched('ExampleJob', j => Boolean(j.name))
  fake.assertChained(['ExampleJob', 'AdHocTestJob'] as const)
  const processed = fake.processed('ExampleJob')
  const failed = fake.failed('ExampleJob')
  void [processed, failed]
}

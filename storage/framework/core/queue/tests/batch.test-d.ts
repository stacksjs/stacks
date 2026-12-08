/**
 * A typed job can be batched without a cast.
 *
 * `BatchableJob.job` was `Job`, which is `Job<unknown>`. A job whose `handle`
 * takes a specific payload is not assignable to that (the handler is
 * contravariant in its payload), so `Batch.create([{ job: TypedJob, payload }])`
 * failed `tsc` with TS2345 for every real job. Nothing executes; it is checked
 * by `bun run typecheck`.
 */

import { Job } from '../src/action'
import { Batch, batchable, Bus } from '../src'

const typed = new Job<{ country: string }>({ name: 'TypedJob', handle: async (_payload: { country: string }) => {} })

export const typedJobsBatch = (): void => {
  void Batch.create([typed, { job: typed, payload: { country: 'FR' } }])
  void Bus.batch([typed])
}

export const batchableChecksThePayload = (): void => {
  void Batch.create([batchable(typed, { country: 'LU' })])
  // @ts-expect-error - the payload must be the job's own.
  batchable(typed, { country: 1 })
}

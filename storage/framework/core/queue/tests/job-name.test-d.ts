/**
 * A job can be named with or without its `Job` suffix, as the runtime allows.
 *
 * `resolveJobFile` tries `<name>.ts` and then `<name>Job.ts`: the mailer
 * dispatches `SendEmail` while the framework ships `SendEmailJob.ts`. The type
 * was `keyof Jobs`, the file names only, so once an app's registry was filled
 * `job('SendEmail')` - the call `mail.queue()` makes, and the one the
 * framework's own tests use - failed `buddy test:types` with TS2345.
 *
 * The registry here is the framework's real one, via `registries.d.ts` (see
 * `tsconfig.type-tests.json`). Nothing executes; it is checked by
 * `bun run typecheck`.
 */

import type { EmailMessage } from '@stacksjs/types'
import { Batch } from '../src/batch'
import { Bus, chainable } from '../src/chain'
import { Job } from '../src/action'
import { onQueueEvent } from '../src/events'
import { job, Jobs } from '../src/job'

declare const message: EmailMessage

// Both spellings resolve, and both carry SendEmailJob's declared payload.
export const suffixless = (): void => {
  job('SendEmail', { message })
  job('SendEmailJob', { message })
  void Jobs.dispatch('SendEmail', { message })
  void Jobs.make('SendEmail', { message })
  void Jobs.dispatchIf(true, 'SendEmail', { message })
  void Jobs.dispatchUnless(false, 'SendEmail', { message })
  void Jobs.dispatchNow('SendEmail', { message })
  void Jobs.dispatchAfter(60, 'SendEmail', { message })
  void Jobs.dispatchOnce('dedup-1', 'SendEmail', { message })
  void Jobs.dispatchAfterCommit('SendEmail', { message })
}

export const suffixlessPayloadIsChecked = (): void => {
  // @ts-expect-error - 'mesage' is not a member of SendEmailJob's payload.
  job('SendEmail', { mesage: message })
  // @ts-expect-error - SendEmailJob declares a required payload, so omitting it is rejected.
  job('SendEmail')
  // @ts-expect-error - Jobs.dispatch enforces the same required payload.
  void Jobs.dispatch('SendEmail')
  // @ts-expect-error - Jobs.make enforces the same required payload.
  Jobs.make('SendEmail')
  // @ts-expect-error - Jobs.dispatchAfter enforces the same required payload.
  Jobs.dispatchAfter(30, 'SendEmail')
}

export const stillRejectsUnknownNames = (): void => {
  // @ts-expect-error - no job resolves under this name, with or without the suffix.
  job('SendEmial')
  // @ts-expect-error - the bare suffix is not a job.
  job('')
}

export const chainAndEvents = (): void => {
  const typedStep = new Job({
    name: 'TypedStep',
    async handle(payload: { id: number }) {
      return payload.id
    },
  })
  const optionalStep = new Job({
    name: 'OptionalStep',
    async handle(payload?: { dryRun?: boolean }) {
      return payload?.dryRun
    },
  })

  Bus.chain([
    'SendEmail',
    { job: 'SendEmail', payload: { message } },
    chainable(typedStep, { id: 42 }),
    chainable(typedStep, { id: 42 }, { queue: 'high' }),
    chainable(optionalStep),
    chainable(optionalStep, { dryRun: true }),
  ]).catchJob('SendEmail', { message })

  // @ts-expect-error - unknown job name rejected in Bus.chain
  Bus.chain(['SendEmial'])

  // @ts-expect-error - wrong payload shape for SendEmail in Bus.chain
  Bus.chain([{ job: 'SendEmail', payload: { mesage: message } }])

  // @ts-expect-error - omitting required payload on named chain step is rejected
  Bus.chain([{ job: 'SendEmail' }])

  // @ts-expect-error - wrong payload shape rejected by chainable()
  chainable(typedStep, { id: 'wrong' })

  // @ts-expect-error - missing required payload rejected by chainable()
  chainable(typedStep)

  // @ts-expect-error - catchJob rejects unknown job names
  Bus.chain([]).catchJob('SendEmial')

  // @ts-expect-error - catchJob enforces required payload for registered jobs
  Bus.chain([]).catchJob('SendEmail')

  // @ts-expect-error - catchJob checks payload shape for registered jobs
  Bus.chain([]).catchJob('SendEmail', { mesage: message })

  Batch.create([]).thenHandler({ kind: 'job', name: 'SendEmail', payload: { message } })
  // @ts-expect-error - persistent batch job handler enforces required payload
  Batch.create([]).thenHandler({ kind: 'job', name: 'SendEmail' })

  onQueueEvent('job:failed', (payload) => {
    const err: Error | undefined = payload.error
    void err
  })
}

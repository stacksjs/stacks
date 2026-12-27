import { log } from '@stacksjs/logging'

/**
 * What a worker asks before it takes a job: is this queue paused, by
 * `pauseQueue()` or by the circuit breaker? Every driver asks the same thing of
 * the app's database, whatever its jobs are kept in.
 *
 * While the database cannot answer, a queue stays as it was last seen: an
 * outage must not start a queue somebody paused, nor stop the others.
 */
export function createPauseCheck(): (queueName: string) => Promise<boolean> {
  const paused = new Set<string>()
  let unanswered = false

  return async (queueName) => {
    let isPaused: boolean

    try {
      const { isCircuitOpen } = await import('./circuit-breaker')
      isPaused = await isCircuitOpen(queueName)
      unanswered = false
    }
    catch (error) {
      if (!unanswered)
        log.warn('[queue] Could not ask whether a queue is paused, so each stays as it was:', error)
      unanswered = true
      return paused.has(queueName)
    }

    if (isPaused && !paused.has(queueName)) {
      paused.add(queueName)
      log.info(`[queue] "${queueName}" is paused: taking no jobs from it until it is resumed`)
    }
    else if (!isPaused && paused.delete(queueName)) {
      log.info(`[queue] "${queueName}" is resumed`)
    }

    return isPaused
  }
}

/**
 * Tell the circuit breaker how a job ended: it succeeded, or it failed for
 * good. A try that is followed by another is neither. Answers whether that
 * paused the queue. Never throws, as the job is over whatever comes of this.
 */
export async function recordCircuitOutcome(queueName: string, succeeded: boolean): Promise<boolean> {
  try {
    const { recordCircuitFailure, recordCircuitSuccess } = await import('./circuit-breaker')

    if (!succeeded)
      return await recordCircuitFailure(queueName)

    await recordCircuitSuccess(queueName)
  }
  catch (error) {
    log.debug(`[queue] Could not record an outcome for the circuit breaker of "${queueName}":`, error)
  }

  return false
}

import type { EmailDriver, EmailDriverConfig, EmailMessage, EmailResult, EmailTemplateOptions } from '@stacksjs/types'
import type { TemplateOptions } from '../template'
import { log } from '@stacksjs/logging'
import { BaseEmailDriver } from './base'

export interface RoundRobinAttemptError {
  driver: string
  message: string
}

export interface RoundRobinDriverOptions extends EmailDriverConfig {
  /** Optional custom name for this round-robin driver instance. */
  name?: string
  /** Initial driver index to start rotation at (defaults to 0). */
  startIndex?: number
}

/**
 * Round-robin email driver.
 *
 * Distributes outbound messages evenly across a pool of drivers by
 * advancing the starting index on every send. If the selected driver
 * fails (throws or returns `{ success: false }`), it automatically
 * falls back through the remaining drivers in rotation order until
 * one succeeds or all have been exhausted.
 */
export class RoundRobinEmailDriver extends BaseEmailDriver {
  public name: string
  private readonly drivers: EmailDriver[]
  private currentIndex: number
  private lastErrors: RoundRobinAttemptError[] = []

  constructor(drivers: EmailDriver[], options?: RoundRobinDriverOptions) {
    super(options)
    this.name = options?.name || 'round-robin'
    this.drivers = [...drivers]
    this.currentIndex = drivers.length > 0 && options?.startIndex
      ? ((options.startIndex % drivers.length) + drivers.length) % drivers.length
      : 0
  }

  /**
   * Return the pool of underlying drivers.
   */
  public getDrivers(): readonly EmailDriver[] {
    return this.drivers
  }

  /**
   * Return the index of the next driver to be selected.
   */
  public getNextIndex(): number {
    return this.currentIndex
  }

  /**
   * Reset the rotation cursor to a specific index (defaults to 0).
   */
  public resetIndex(index = 0): void {
    this.currentIndex = this.drivers.length > 0
      ? ((index % this.drivers.length) + this.drivers.length) % this.drivers.length
      : 0
  }

  /**
   * Return errors recorded during the most recent `send()` attempt.
   */
  public getLastErrors(): readonly RoundRobinAttemptError[] {
    return this.lastErrors
  }

  public async send(message: EmailMessage, options?: TemplateOptions): Promise<EmailResult> {
    const attemptErrors: RoundRobinAttemptError[] = []

    const count = this.drivers.length

    if (count === 0) {
      this.lastErrors = attemptErrors
      return {
        success: false,
        provider: this.name,
        message: 'RoundRobinEmailDriver has no configured drivers',
      }
    }

    const startIndex = this.currentIndex
    this.currentIndex = (this.currentIndex + 1) % count

    for (let offset = 0; offset < count; offset++) {
      const driver = this.drivers[(startIndex + offset) % count]!

      try {
        const result = await driver.send(message, options as EmailTemplateOptions | undefined)

        if (result.success) {
          this.lastErrors = attemptErrors
          return result
        }

        const errMsg = result.message || 'Driver returned unsuccessful result'
        attemptErrors.push({ driver: driver.name, message: errMsg })
        // A backup would receive the original envelope, including opted-out addresses.
        if (result.suppressed?.length) {
          this.lastErrors = attemptErrors
          return result
        }

        log.warn(`[${this.name}] Driver '${driver.name}' failed; rotating to next driver`, {
          driver: driver.name,
          reason: errMsg,
        })
      }
      catch (error: unknown) {
        const errMsg = error instanceof Error ? error.message : String(error)
        attemptErrors.push({ driver: driver.name, message: errMsg })
        log.warn(`[${this.name}] Driver '${driver.name}' threw; rotating to next driver`, {
          driver: driver.name,
          reason: errMsg,
        })
      }
    }

    this.lastErrors = attemptErrors
    const summary = attemptErrors
      .map(e => `${e.driver}: ${e.message}`)
      .join('; ')

    return {
      success: false,
      provider: this.name,
      message: `All round-robin email drivers failed (${summary})`,
    }
  }
}

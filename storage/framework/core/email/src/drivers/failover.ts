import type { EmailDriver, EmailDriverConfig, EmailMessage, EmailResult, EmailTemplateOptions } from '@stacksjs/types'
import type { TemplateOptions } from '../template'
import { log } from '@stacksjs/logging'
import { BaseEmailDriver } from './base'

export interface FailoverAttemptError {
  driver: string
  message: string
}

export interface FailoverDriverOptions extends EmailDriverConfig {
  /** Optional custom name for this failover driver instance. */
  name?: string
}

/**
 * Failover email driver.
 *
 * Attempts delivery across an ordered list of underlying drivers,
 * stopping at the first driver that succeeds. Failed attempts (either
 * thrown exceptions or `{ success: false }` results) are recorded and
 * logged so operators can diagnose degraded providers while keeping
 * outbound mail flowing.
 */
export class FailoverEmailDriver extends BaseEmailDriver {
  public name: string
  private readonly drivers: EmailDriver[]
  private lastErrors: FailoverAttemptError[] = []

  constructor(drivers: EmailDriver[], options?: FailoverDriverOptions) {
    super(options)
    this.name = options?.name || 'failover'
    this.drivers = [...drivers]
  }

  /**
   * Return the list of underlying drivers configured for failover.
   */
  public getDrivers(): readonly EmailDriver[] {
    return this.drivers
  }

  /**
   * Return errors recorded during the most recent `send()` attempt.
   */
  public getLastErrors(): readonly FailoverAttemptError[] {
    return this.lastErrors
  }

  public async send(message: EmailMessage, options?: TemplateOptions): Promise<EmailResult> {
    const attemptErrors: FailoverAttemptError[] = []

    if (this.drivers.length === 0) {
      this.lastErrors = attemptErrors
      return {
        success: false,
        provider: this.name,
        message: 'FailoverEmailDriver has no configured drivers',
      }
    }

    for (const driver of this.drivers) {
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

        log.warn(`[${this.name}] Driver '${driver.name}' failed; failing over to next driver`, {
          driver: driver.name,
          reason: errMsg,
        })
      }
      catch (error: unknown) {
        const errMsg = error instanceof Error ? error.message : String(error)
        attemptErrors.push({ driver: driver.name, message: errMsg })
        log.warn(`[${this.name}] Driver '${driver.name}' threw; failing over to next driver`, {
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
      message: `All failover email drivers failed (${summary})`,
    }
  }
}

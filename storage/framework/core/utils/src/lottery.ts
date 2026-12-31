/**
 * Laravel 11/12 `Lottery` utility for probabilistic sampling, feature rollouts,
 * and error-reporting throttling with full deterministic test controls.
 */

export type LotteryResultFactory = (chances: number, outOf?: number) => boolean

let forcedResultFactory: LotteryResultFactory | null = null

export class Lottery<TWin = boolean, TLose = boolean> {
  private readonly chances: number
  private readonly outOf?: number
  private winnerCallback: () => TWin
  private loserCallback: () => TLose

  private constructor(chances: number, outOf?: number) {
    if (!Number.isFinite(chances) || chances < 0) {
      throw new RangeError(`Lottery chances must be a non-negative finite number, got ${chances}.`)
    }

    if (outOf !== undefined) {
      if (!Number.isFinite(outOf) || outOf <= 0) {
        throw new RangeError(`Lottery outOf must be a positive finite number, got ${outOf}.`)
      }
    }
    else if (chances > 1) {
      throw new RangeError(`Lottery probability without outOf must be between 0 and 1, got ${chances}.`)
    }

    this.chances = chances
    this.outOf = outOf
    this.winnerCallback = (() => true) as unknown as () => TWin
    this.loserCallback = (() => false) as unknown as () => TLose
  }

  /**
   * Create a new Lottery instance with `chances` out of `outOf` (e.g.
   * `Lottery.odds(1, 100)`) or a float probability in `[0, 1]` (e.g.
   * `Lottery.odds(0.25)`).
   */
  static odds(chances: number, outOf?: number): Lottery<boolean, boolean> {
    return new Lottery<boolean, boolean>(chances, outOf)
  }

  /** Force a deterministic sequence of win/loss results for tests. */
  static fix(sequence: readonly boolean[], whenMissing?: () => boolean): void {
    let index = 0
    forcedResultFactory = (chances, outOf) => {
      if (index < sequence.length) {
        return Boolean(sequence[index++])
      }

      if (whenMissing) {
        return Boolean(whenMissing())
      }

      return Lottery.defaultResult(chances, outOf)
    }
  }

  /** Force all lotteries to win. If `callback` is provided, restores normal behavior afterward (including async callbacks). */
  static alwaysWin(): void
  static alwaysWin<T>(callback: () => T): T
  static alwaysWin<T>(callback?: () => T): T | void {
    const previous = forcedResultFactory
    forcedResultFactory = () => true
    if (!callback)
      return

    try {
      const result = callback()
      if (result && typeof (result as unknown as PromiseLike<unknown>).then === 'function') {
        return (result as unknown as Promise<unknown>).finally(() => {
          forcedResultFactory = previous
        }) as unknown as T
      }

      forcedResultFactory = previous
      return result
    }
    catch (error) {
      forcedResultFactory = previous
      throw error
    }
  }

  /** Force all lotteries to lose. If `callback` is provided, restores normal behavior afterward (including async callbacks). */
  static alwaysLose(): void
  static alwaysLose<T>(callback: () => T): T
  static alwaysLose<T>(callback?: () => T): T | void {
    const previous = forcedResultFactory
    forcedResultFactory = () => false
    if (!callback)
      return

    try {
      const result = callback()
      if (result && typeof (result as unknown as PromiseLike<unknown>).then === 'function') {
        return (result as unknown as Promise<unknown>).finally(() => {
          forcedResultFactory = previous
        }) as unknown as T
      }

      forcedResultFactory = previous
      return result
    }
    catch (error) {
      forcedResultFactory = previous
      throw error
    }
  }

  /** Force results with a custom factory function. */
  static forceResultWith(factory: LotteryResultFactory): void {
    forcedResultFactory = factory
  }

  /** Restore normal random lottery evaluation. */
  static determineResultNormally(): void {
    forcedResultFactory = null
  }

  private static defaultResult(chances: number, outOf?: number): boolean {
    if (outOf === undefined) {
      if (chances <= 0)
        return false
      if (chances >= 1)
        return true

      return Math.random() < chances
    }

    if (chances <= 0)
      return false
    if (chances >= outOf)
      return true

    return Math.random() * outOf < chances
  }

  /** Register the callback invoked when the lottery wins. */
  winner<W>(callback: () => W): Lottery<W, TLose> {
    const self = this as unknown as Lottery<W, TLose>
    self.winnerCallback = callback
    return self
  }

  /** Register the callback invoked when the lottery loses. */
  loser<L>(callback: () => L): Lottery<TWin, L> {
    const self = this as unknown as Lottery<TWin, L>
    self.loserCallback = callback
    return self
  }

  private wins(): boolean {
    if (forcedResultFactory)
      return Boolean(forcedResultFactory(this.chances, this.outOf))

    return Lottery.defaultResult(this.chances, this.outOf)
  }

  private runOnce(): TWin | TLose {
    return this.wins() ? this.winnerCallback() : this.loserCallback()
  }

  /**
   * Run the lottery once (returning the winner/loser callback's result) or
   * `times` times (returning an array of results).
   */
  choose(): TWin | TLose
  choose(times: number): Array<TWin | TLose>
  choose(times?: number): (TWin | TLose) | Array<TWin | TLose> {
    if (times === undefined)
      return this.runOnce()

    if (!Number.isFinite(times)) {
      throw new RangeError(`Lottery choose times must be a finite number, got ${times}.`)
    }

    const count = Math.max(0, Math.floor(times))
    const results: Array<TWin | TLose> = []

    for (let i = 0; i < count; i++) {
      results.push(this.runOnce())
    }

    return results
  }
}

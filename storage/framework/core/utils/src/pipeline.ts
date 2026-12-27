export type PipeFunction<T, R = T> = (data: T, next: (data: T) => R) => R

export interface PipeClass<T, R = T> {
  handle: PipeFunction<T, R>
}

export type Pipe<T, R = T> = PipeFunction<T, R> | PipeClass<T, R>

export class Pipeline<T> {
  private passable!: T
  private pipes: Pipe<T, any>[] = []
  private method = 'handle'

  static send<T>(passable: T): Pipeline<T> {
    const pipeline = new Pipeline<T>()
    pipeline.passable = passable
    return pipeline
  }

  through(pipes: readonly Pipe<T, any>[]): this {
    this.pipes = [...pipes]
    return this
  }

  pipe(...pipes: Pipe<T, any>[]): this {
    this.pipes.push(...pipes)
    return this
  }

  via(method: string): this {
    this.method = method
    return this
  }

  then<R = T>(destination: (data: T) => R): R {
    const pipeline = this.pipes.reduceRight(
      (next: (data: T) => R, pipe: Pipe<T, R>) => {
        return (passable: T) => {
          if (typeof pipe === 'function') {
            return pipe(passable, next)
          }

          const handler = (pipe as unknown as Record<string, unknown>)[this.method]
          if (typeof handler === 'function') {
            return handler.call(pipe, passable, next) as R
          }

          return next(passable)
        }
      },
      destination,
    )

    return pipeline(this.passable)
  }

  thenReturn(): T {
    return this.then(passable => passable)
  }
}

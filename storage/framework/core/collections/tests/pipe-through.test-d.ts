import { collect, pipeThrough } from '../src/extensions'

type Assert<T extends true> = T
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false

export function typedPipeThrough(): void {
  const total = collect([1, 2, 3]).pipeThrough([
    c => c.map(n => n * 2),
    c => c.all().reduce((a, b) => a + b, 0),
    n => `total:${n}`,
  ])
  // eslint-disable-next-line pickier/no-unused-vars
  type TotalIsString = Assert<Equal<typeof total, string>>

  const standalone = pipeThrough(10, [
    n => n + 5,
    n => String(n),
    s => s.length,
  ])
  // eslint-disable-next-line pickier/no-unused-vars
  type StandaloneIsNumber = Assert<Equal<typeof standalone, number>>

  void [total, standalone]
}

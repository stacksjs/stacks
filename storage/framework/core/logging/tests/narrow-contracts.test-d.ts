import type { dd, dump, echo } from '../src/index'

type IsAny<T> = 0 extends (1 & T) ? true : false
type AssertTrue<T extends true> = T

// dump, dd, echo take unknown[], never any[]
export type _DumpArgNotAny = AssertTrue<IsAny<Parameters<typeof dump>[0]> extends false ? true : false>
export type _DdArgNotAny = AssertTrue<IsAny<Parameters<typeof dd>[0]> extends false ? true : false>
export type _EchoArgNotAny = AssertTrue<IsAny<Parameters<typeof echo>[0]> extends false ? true : false>

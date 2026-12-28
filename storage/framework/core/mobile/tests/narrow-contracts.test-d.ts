import type { craftRoot, nativeFunction, nativeFunctionNow } from '../src/bridge'

type IsAny<T> = 0 extends (1 & T) ? true : false
type AssertTrue<T extends true> = T

// Bridge helpers return unknown-valued records and functions, never any
export type _CraftRootNotAny = AssertTrue<IsAny<NonNullable<ReturnType<typeof craftRoot>>[string]> extends false ? true : false>
export type _NativeFnNowParamNotAny = AssertTrue<IsAny<Parameters<NonNullable<ReturnType<typeof nativeFunctionNow>>>[0]> extends false ? true : false>
export type _NativeFnParamNotAny = AssertTrue<IsAny<Parameters<NonNullable<Awaited<ReturnType<typeof nativeFunction>>>>[0]> extends false ? true : false>

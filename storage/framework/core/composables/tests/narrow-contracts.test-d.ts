import type { Ref } from '@stacksjs/stx'
import type { computedAsync } from '../src/computedAsync'
import type { computedEager } from '../src/computedEager'
import type { createSharedComposable } from '../src/createSharedComposable'
import type { useDebounceFn } from '../src/useDebounceFn'
import type { useLastChanged } from '../src/useLastChanged'
import type { useMemoize } from '../src/useMemoize'
import type { useThrottleFn } from '../src/useThrottleFn'
import type { useToString } from '../src/useToString'

type IsAny<T> = 0 extends (1 & T) ? true : false
type AssertTrue<T extends true> = T

// useToString takes MaybeRefOrGetter<unknown>, never any
export type _ToStringNotAny = AssertTrue<IsAny<Parameters<typeof useToString>[0]> extends false ? true : false>

// useLastChanged, computedEager, computedAsync accept typed refs without any
declare const countRef: Ref<number>
declare const labelRef: Ref<string>
declare const checkEager: typeof computedEager
declare const checkAsync: typeof computedAsync
declare const checkLastChanged: typeof useLastChanged
export const _eager = checkEager(() => `${labelRef.value}:${countRef.value}`, [countRef, labelRef])
export const _async = checkAsync(async () => countRef.value * 2, 0, [countRef, labelRef])
export const _lastChanged = checkLastChanged(countRef)

// useDebounceFn, useThrottleFn, createSharedComposable, useMemoize preserve exact signatures
declare const handler: (id: number, name: string) => boolean
declare const checkDebounce: typeof useDebounceFn
declare const checkThrottle: typeof useThrottleFn
declare const checkShared: typeof createSharedComposable
declare const checkMemoize: typeof useMemoize
export const _debounced = checkDebounce(handler, 100)
export const _throttled = checkThrottle(handler, 100)
export const _shared = checkShared(handler)
export const _memoized = checkMemoize(handler)
export type _MemoizedReturn = AssertTrue<ReturnType<typeof _memoized> extends boolean ? true : false>

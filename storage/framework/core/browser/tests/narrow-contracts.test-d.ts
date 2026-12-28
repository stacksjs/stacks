import type { loadCardElement, loadPaymentElement, StripeElementLike, StripeElementsLike } from '../src/utils/billable'
import type { debounce } from '../src/utils/debounce'
import type { ControlledPromise } from '../src/utils/promise'
import type { throttle } from '../src/utils/throttle'

type IsAny<T> = 0 extends (1 & T) ? true : false
type AssertTrue<T extends true> = T

// Stripe helpers return structured element types, never any
export type _CardElementReturn = AssertTrue<Awaited<ReturnType<typeof loadCardElement>> extends StripeElementLike ? true : false>
export type _PaymentElementReturn = AssertTrue<Awaited<ReturnType<typeof loadPaymentElement>> extends StripeElementsLike ? true : false>

// ControlledPromise.reject accepts unknown, never any
export type _ControlledPromiseRejectNotAny = AssertTrue<IsAny<Parameters<ControlledPromise['reject']>[0]> extends false ? true : false>

// debounce and throttle preserve exact parameter & return types without any
declare const fn: (id: number, label: string) => boolean
type DebouncedFn = ReturnType<typeof debounce<typeof fn>>
type ThrottledFn = ReturnType<typeof throttle<typeof fn>>
export type _DebouncedParamsPreserved = AssertTrue<Parameters<DebouncedFn> extends [id: number, label: string] ? true : false>
export type _DebouncedReturnPreserved = AssertTrue<Awaited<ReturnType<DebouncedFn>> extends boolean | undefined ? true : false>
export type _ThrottledParamsPreserved = AssertTrue<Parameters<ThrottledFn> extends [id: number, label: string] ? true : false>

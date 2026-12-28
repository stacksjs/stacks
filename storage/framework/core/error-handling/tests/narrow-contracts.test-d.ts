import type { ErrorConstructor } from '../src/exceptions'
import type { ThrowableInput } from '../src/utils'

type IsAny<T> = 0 extends (1 & T) ? true : false
type AssertTrue<T extends true> = T

class CustomDomainError extends Error {
  constructor(public readonly code: number, message: string) {
    super(message)
  }
}

// ErrorConstructor and ThrowableInput use contravariant never[], never any[]
export type _ErrorCtorAcceptsTypedSubclass = AssertTrue<typeof CustomDomainError extends ErrorConstructor<CustomDomainError> ? true : false>
export type _ThrowableAcceptsTypedSubclass = AssertTrue<typeof CustomDomainError extends ThrowableInput ? true : false>
export type _ErrorCtorParamNotAny = AssertTrue<IsAny<ConstructorParameters<ErrorConstructor>[0]> extends false ? true : false>

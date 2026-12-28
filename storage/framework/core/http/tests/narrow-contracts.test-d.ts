import type { HttpRequest } from '../src/client'

type IsAny<T> = 0 extends (1 & T) ? true : false
type AssertTrue<T extends true> = T

// HttpRequest.data() returns Record<string, unknown>, never Record<string, any>
export type _HttpRequestDataNotAny = AssertTrue<IsAny<ReturnType<HttpRequest['data']>[string]> extends false ? true : false>

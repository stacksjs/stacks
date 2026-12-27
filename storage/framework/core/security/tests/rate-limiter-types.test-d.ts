import type { Limit, NamedLimiterCallback, RateLimiter, RateLimiterManager } from '../src/rate-limiter'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _LimitResponseReq = Expect<Equal<Parameters<Parameters<Limit['response']>[0]>[0], Request>>
type _ManagerForCtx = Expect<Equal<Parameters<Parameters<RateLimiterManager['for']>[1]>[0], unknown>>
type _ManagerLimiter = Expect<Equal<ReturnType<RateLimiterManager['limiter']>, NamedLimiterCallback<unknown> | undefined>>
type _FacadeForCtx = Expect<Equal<Parameters<Parameters<typeof RateLimiter.for>[1]>[0], unknown>>
type _FacadeLimiter = Expect<Equal<ReturnType<typeof RateLimiter.limiter>, NamedLimiterCallback<unknown> | undefined>>

type _All = [_LimitResponseReq, _ManagerForCtx, _ManagerLimiter, _FacadeForCtx, _FacadeLimiter]
export type { _All }

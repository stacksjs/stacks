import type { AuthToken, AuthenticatedUser, TokenCreateOptions } from '@stacksjs/types'
import type { Auth } from '../src/authentication'
import type { AbilityArgs, GateCallback, Policy, PolicyMethod } from '../src/gate'
import type { AuthGuard, StatefulAuthGuard, StatefulGuardLoginResult } from '../src/guards'
import type { BasePolicy } from '../src/policy'
import { createGuard } from '../src/guards'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false
type IsAny<T> = 0 extends (1 & T) ? true : false

// AuthGuard defaults to unknown login result instead of any
type _GuardLoginDefault = Expect<Equal<ReturnType<AuthGuard['login']>, Promise<unknown>>>
type _GuardUserDefault = Expect<Equal<ReturnType<AuthGuard['user']>, Promise<AuthenticatedUser | undefined>>>

// Auth.guard('web') and Auth.guard('api') infer exact guard and login return types
type SignedInUser = NonNullable<Awaited<ReturnType<typeof Auth.user>>>
const checkNamedGuards = () => {
  // Called rather than read through ReturnType, which widens TUser to unknown.
  const d = (null as unknown as typeof Auth).guard()
  type _DefaultGuard = Expect<Equal<typeof d, AuthGuard<SignedInUser>>>
  type _DefaultGuardUserNotAny = Expect<Equal<IsAny<Awaited<ReturnType<typeof d.user>>>, false>>
  const _dCheck: [_DefaultGuard, _DefaultGuardUserNotAny] = [true, true]
  const w = (null as unknown as typeof Auth).guard('web')
  const a = (null as unknown as typeof Auth).guard('api')
  const _wCheck: StatefulAuthGuard<NonNullable<Awaited<ReturnType<typeof w.user>>>> = w
  const _wLogin: Promise<StatefulGuardLoginResult<NonNullable<Awaited<ReturnType<typeof w.user>>>> | null> = w.login({ email: 'a@b.com', password: 'x' })
  const _aLogin: Promise<{ user: NonNullable<Awaited<ReturnType<typeof a.user>>>, token: AuthToken, refreshToken?: string, expiresIn?: number } | null> = a.login({ email: 'a@b.com', password: 'x' }, {} satisfies TokenCreateOptions)
  return [_dCheck, _wCheck, _wLogin, _aLogin]
}
void checkNamedGuards

// createGuard defaults TUser to AuthenticatedUser, never any
const defaultGuard = createGuard('custom', {
  provider: { retrieveById: async () => null },
})
type _CreateGuardNotAny = Expect<Equal<IsAny<Awaited<ReturnType<typeof defaultGuard.user>>>, false>>

// Policy & BasePolicy default to unknown instead of any
type _PolicyViewParam = Expect<Equal<Parameters<NonNullable<Policy['view']>>[1], unknown>>
type _BasePolicyViewParam = Expect<Equal<Parameters<NonNullable<BasePolicy['view']>>[1], unknown>>
type _PolicyMethodNotAny = Expect<Equal<IsAny<Parameters<PolicyMethod>[1]>, false>>
type _GateCallbackNotAny = Expect<Equal<IsAny<Parameters<GateCallback>[1]>, false>>
type _UnknownAbilityArgs = Expect<Equal<AbilityArgs<'dynamic-ability'>, unknown[]>>

type _All = [
  _GuardLoginDefault,
  _GuardUserDefault,
  _CreateGuardNotAny,
  _PolicyViewParam,
  _BasePolicyViewParam,
  _PolicyMethodNotAny,
  _GateCallbackNotAny,
  _UnknownAbilityArgs,
]
export type { _All }

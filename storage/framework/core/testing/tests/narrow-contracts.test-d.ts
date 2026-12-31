import type { Cdp, CdpCommandResultMap, CdpEventMap, PausedRequest } from '../src/browser'
import type { FactoryBuilder } from '../src/factory'

type IsAny<T> = 0 extends (1 & T) ? true : false
type AssertTrue<T extends true> = T

// PausedRequest index signature is unknown, never any
export type _PausedRequestIndexNotAny = AssertTrue<IsAny<PausedRequest[string]> extends false ? true : false>

// Cdp.send narrows known CDP command return types without explicit type args
type GetVersionResult = Awaited<ReturnType<typeof sendGetVersion>>
declare const cdp: Cdp

function sendGetVersion() {
  return cdp.send('Browser.getVersion')
}

export type _GetVersionNarrowed = AssertTrue<GetVersionResult['userAgent'] extends string ? true : false>
export type _GetVersionMatchesMap = AssertTrue<GetVersionResult extends CdpCommandResultMap['Browser.getVersion'] ? true : false>

// Cdp.evaluate defaults to unknown, never any
type DefaultEval = Awaited<ReturnType<typeof evalDefault>>

function evalDefault() {
  return cdp.evaluate('1 + 1')
}

export type _EvalDefaultNotAny = AssertTrue<IsAny<DefaultEval> extends false ? true : false>

// Cdp.once narrows known event payloads via CdpEventMap
type PausedEvent = Awaited<ReturnType<typeof oncePaused>>

function oncePaused() {
  return cdp.once('Fetch.requestPaused')
}

export type _OncePausedNarrowed = AssertTrue<PausedEvent extends CdpEventMap['Fetch.requestPaused'] ? true : false>

// FactoryBuilder.for / .has / .hasAttached accept strongly-typed interfaces without any
interface UserRow { id: number, name: string }
interface PostRow { id: number, user_id: number, title: string }
declare const postFactory: FactoryBuilder<PostRow, false>
declare const userFactory: FactoryBuilder<UserRow, false>
declare const userRow: UserRow
export const _typedFor = postFactory.for(userFactory).for(userRow)
export const _typedHas = userFactory.has(postFactory)

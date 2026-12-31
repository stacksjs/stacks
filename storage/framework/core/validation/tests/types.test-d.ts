import type { ValidationResult } from '@stacksjs/ts-validation'
import type { ResolvedSyncValidationRule } from '../src/custom-validator'
import type { ErrorReporterContract } from '../src/rules'
import { customValidate, validateFieldAsync } from '../src/index'
import {
  isArray,
  isDate,
  isDef,
  isFloat,
  isInteger,
  isMap,
  isNegative,
  isNull,
  isPositive,
  isPrimitive,
  isPromise,
  isRegExp,
  isSet,
  isSymbol,
  isUndefined,
} from '../src/is'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// Type guards narrow unknown without any
declare const u: unknown

if (isMap(u)) {
  type _Map = Expect<Equal<typeof u, Map<unknown, unknown>>>
  const _ok: _Map = true
  void _ok
}

if (isSet(u)) {
  type _Set = Expect<Equal<typeof u, Set<unknown>>>
  const _ok: _Set = true
  void _ok
}

if (isPromise(u)) {
  type _Prom = Expect<Equal<typeof u, Promise<unknown>>>
  const _ok: _Prom = true
  void _ok
}

if (isDate(u)) {
  type _Date = Expect<Equal<typeof u, Date>>
  const _ok: _Date = true
  void _ok
}

if (isRegExp(u)) {
  type _Re = Expect<Equal<typeof u, RegExp>>
  const _ok: _Re = true
  void _ok
}

if (isArray(u)) {
  type _Arr = Expect<Equal<typeof u, unknown[]>>
  const _ok: _Arr = true
  void _ok
}

if (isSymbol(u)) {
  type _Sym = Expect<Equal<typeof u, symbol>>
  const _ok: _Sym = true
  void _ok
}

if (isNull(u)) {
  type _Null = Expect<Equal<typeof u, null>>
  const _ok: _Null = true
  void _ok
}

if (isUndefined(u)) {
  type _Undef = Expect<Equal<typeof u, undefined>>
  const _ok: _Undef = true
  void _ok
}

if (isInteger(u) || isFloat(u) || isPositive(u) || isNegative(u)) {
  type _Num = Expect<Equal<typeof u, number>>
  const _ok: _Num = true
  void _ok
}

if (isPrimitive(u)) {
  type _Prim = Expect<Equal<typeof u, string | number | boolean | symbol | null | undefined>>
  const _ok: _Prim = true
  void _ok
}

// isDef excludes undefined without defaulting T to any
declare const maybeName: string | undefined

if (isDef(maybeName)) {
  type _Def = Expect<Equal<typeof maybeName, string>>
  const _ok: _Def = true
  void _ok
}

// validateFieldAsync & customValidate return ValidationResult instead of any
type _AsyncRet = Expect<Equal<Awaited<ReturnType<typeof validateFieldAsync>>, ValidationResult>>
type _CustomRet = Expect<Equal<Awaited<ReturnType<typeof customValidate>>, ValidationResult>>

// ErrorReporterContract & ResolvedSyncValidationRule avoid any
type _ReportArgs = Expect<Equal<Parameters<ErrorReporterContract['report']>[3], Record<string, unknown> | undefined>>
type _SyncRuleParam = Expect<Equal<Parameters<ResolvedSyncValidationRule['validate']>[0], unknown>>

type _All = [_AsyncRet, _CustomRet, _ReportArgs, _SyncRuleParam]
export type { _All }

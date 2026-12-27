import type { applyCasts, dropHiddenInputs, stampOwnership, toSnakeCaseKeys } from '../src/auto-crud'
import type {
  createModelStateMachineHelper,
  defineStateMachine,
  ModelStateMachineMethods,
  StateGuardFn,
  StateMachine,
} from '../src/state-machine'
import type {
  DiscardedAttributeViolationHandler,
  LazyLoadingViolationHandler,
  MissingAttributeViolationHandler,
} from '../src/strict-mode'
import type { BillableModel, createBillableMethods } from '../src/traits/billable'
import type { TrailHooks, TrailModel } from '../src/traits/trail-scope'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false
type IsAny<T> = 0 extends (1 & T) ? true : false

// State machine defaults use Record<string, unknown>, never any
type _GuardDefault = Expect<Equal<Parameters<StateGuardFn>[0], Record<string, unknown>>>
type _MachineDefault = Expect<Equal<ReturnType<StateMachine['transition']>, Promise<Record<string, unknown>>>>
type _DefineDefault = Expect<Equal<IsAny<ReturnType<typeof defineStateMachine>>, false>>

// ModelStateMachineMethods preserves concrete model type on transitionTo
interface OrderRow {
  id: number
  status: 'draft' | 'paid'
}
declare const helper: ReturnType<typeof createModelStateMachineHelper<OrderRow>>
type _TransitionReturn = Expect<Equal<ReturnType<typeof helper.transitionTo>, Promise<OrderRow>>>
type _MethodsDefault = Expect<Equal<ReturnType<ModelStateMachineMethods['transitionTo']>, Promise<Record<string, unknown>>>>

// Strict mode handlers receive unknown instead of any
type _LazyModel = Expect<Equal<Parameters<LazyLoadingViolationHandler>[0], unknown>>
type _MissingModel = Expect<Equal<Parameters<MissingAttributeViolationHandler>[0], unknown>>
type _DiscardedModel = Expect<Equal<Parameters<DiscardedAttributeViolationHandler>[0], unknown>>

// Auto-CRUD helpers preserve concrete types and avoid any
type _SnakeKeys = Expect<Equal<ReturnType<typeof toSnakeCaseKeys>, Record<string, unknown>>>
type _StampData = Expect<Equal<ReturnType<typeof stampOwnership>['data'], Record<string, unknown>>>
type _DropHidden = Expect<Equal<ReturnType<typeof dropHiddenInputs>, Record<string, unknown>>>
type _ApplyCastsPreservesRow = Expect<Equal<ReturnType<typeof applyCasts<{ active: boolean }>>, { active: boolean }>>

// Billable trait requires BillableModel (extends Payer), never any
type BillableBag = ReturnType<typeof createBillableMethods>
type _BillableParam = Expect<Equal<Parameters<BillableBag['checkout']>[0], BillableModel>>
type _BillableConnectParam = Expect<Equal<Parameters<BillableBag['chargeWithSplit']>[0], BillableModel>>

// Trail hooks receive TrailModel instead of any
type _TrailAfterCreate = Expect<Equal<Parameters<NonNullable<TrailHooks['afterCreate']>>[0], TrailModel>>

type _All = [
  _GuardDefault,
  _MachineDefault,
  _DefineDefault,
  _TransitionReturn,
  _MethodsDefault,
  _LazyModel,
  _MissingModel,
  _DiscardedModel,
  _SnakeKeys,
  _StampData,
  _DropHidden,
  _ApplyCastsPreservesRow,
  _BillableParam,
  _BillableConnectParam,
  _TrailAfterCreate,
]
export type { _All }

import type { ProcessLifecycleListener, ProcessLifecycleTarget } from '../src/lifecycle'

type IsAny<T> = 0 extends (1 & T) ? true : false
type AssertTrue<T extends true> = T

// ProcessLifecycleListener uses unknown[], never any[]
export type _ListenerArgsNotAny = AssertTrue<IsAny<Parameters<ProcessLifecycleListener>[0]> extends false ? true : false>
export type _TargetOnListenerNotAny = AssertTrue<IsAny<Parameters<Parameters<ProcessLifecycleTarget['on']>[1]>[0]> extends false ? true : false>

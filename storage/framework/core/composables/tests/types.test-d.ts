import type { EventBusKey } from '../src'
import {
  breakpointsTailwind,
  createEventHook,
  onKeyDown,
  onKeyStroke,
  useBreakpoints,
  useCycleList,
  useEventBus,
  useEventListener,
  useStepper,
} from '../src'

export function checkComposablesNarrowing(win: Window, doc: Document, el: HTMLElement): void {
  useEventListener(win, 'keydown', (e) => {
    const key: string = e.key
    void key
  })
  useEventListener(doc, 'visibilitychange', (e) => {
    const target: EventTarget | null = e.target
    void target
  })
  useEventListener(el, 'click', (e) => {
    const x: number = e.clientX
    void x
  })

  const stepper = useStepper(['billing', 'shipping', 'confirm'], 'shipping')
  const step: 'billing' | 'shipping' | 'confirm' = stepper.current.value
  stepper.goTo('confirm')
  // @ts-expect-error invalid step name is rejected
  stepper.goTo('review')
  // @ts-expect-error invalid initialStep is rejected
  useStepper(['a', 'b'], 'c')

  const cycle = useCycleList(['light', 'dark', 'auto'] as const, { initialValue: 'dark' })
  const mode: 'light' | 'dark' | 'auto' = cycle.state.value
  // @ts-expect-error invalid initialValue is rejected
  useCycleList(['light', 'dark'], { initialValue: 'sepia' })

  const bp = useBreakpoints(breakpointsTailwind)
  const isMd = bp.greaterOrEqual('md')

  const userKey: EventBusKey<{ id: number }> = Symbol('user')
  const userBus = useEventBus(userKey)
  userBus.on((u) => {
    const id: number = u.id
    void id
  })
  userBus.emit({ id: 1 })
  // @ts-expect-error payload must match EventBusKey<{ id: number }>
  userBus.emit({ id: 'wrong' })

  const pingBus = useEventBus<void>('ping')
  pingBus.emit()

  const voidHook = createEventHook<void>()
  voidHook.trigger()

  onKeyStroke(['ArrowUp', 'ArrowDown'] as const, e => void e.key)
  onKeyDown('Escape', e => void e.code)

  void [step, mode, isMd]
}

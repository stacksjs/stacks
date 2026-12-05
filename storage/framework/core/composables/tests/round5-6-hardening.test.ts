import { afterEach, describe, expect, it, mock } from 'bun:test'
import { ref } from '@stacksjs/stx'

const { useInfiniteScroll } = await import('../src/useInfiniteScroll')
const { useIntersectionObserver } = await import('../src/useIntersectionObserver')
const { useResizeObserver } = await import('../src/useResizeObserver')
const { useFocus } = await import('../src/useFocus')
const { useScroll } = await import('../src/useScroll')
const { useDraggable } = await import('../src/useDraggable')
const { useDropZone } = await import('../src/useDropZone')
const { useElementBounding } = await import('../src/useElementBounding')
const { useElementHover } = await import('../src/useElementHover')
const { useElementSize } = await import('../src/useElementSize')
const { useElementVisibility } = await import('../src/useElementVisibility')
const { useFocusWithin } = await import('../src/useFocusWithin')
const { useMouseInElement } = await import('../src/useMouseInElement')
const { useMousePressed } = await import('../src/useMousePressed')
const { useMutationObserver } = await import('../src/useMutationObserver')
const { useParallax } = await import('../src/useParallax')
const { useParentElement } = await import('../src/useParentElement')
const { usePointerLock } = await import('../src/usePointerLock')
const { usePointerSwipe } = await import('../src/usePointerSwipe')
const { useSwipe } = await import('../src/useSwipe')
const { useAnimate } = await import('../src/useAnimate')

const { useToast } = await import('../src/useToast')
const { createQueryClient, useMutation, useQuery } = await import('../src/useQuery')
const { useAsyncState } = await import('../src/useAsyncState')
const { useFetch } = await import('../src/useFetch')
const { useOptimistic } = await import('../src/useOptimistic')
const { usePrefetch } = await import('../src/usePrefetch')
const { useForm } = await import('../src/useForm')
const { useScrollLock } = await import('../src/useScrollLock')
const { useColorMode } = await import('../src/useColorMode')
const { onClickOutside } = await import('../src/onClickOutside')
const { onKeyStroke } = await import('../src/onKeyStroke')
const { useReadAloud } = await import('../src/useReadAloud')
const { useUrlSearchParams } = await import('../src/useUrlSearchParams')

function createEl(overrides: Record<string, any> = {}): HTMLElement & {
  __listeners: Record<string, Set<EventListener>>
  focus: ReturnType<typeof mock>
  blur: ReturnType<typeof mock>
} {
  const listeners: Record<string, Set<EventListener>> = {}
  const el: any = {
    addEventListener: (type: string, fn: EventListener) => {
      if (!listeners[type]) listeners[type] = new Set()
      listeners[type].add(fn)
    },
    removeEventListener: (type: string, fn: EventListener) => {
      listeners[type]?.delete(fn)
    },
    dispatchEvent: (event: Event) => {
      const set = listeners[event.type]
      if (set) {
        for (const fn of set) fn(event)
      }
      return true
    },
    contains: (node: any) => node === el,
    focus: mock(() => {}),
    blur: mock(() => {}),
    setPointerCapture: mock(() => {}),
    requestPointerLock: mock(async () => {}),
    getBoundingClientRect: () => ({
      x: 10,
      y: 20,
      top: 20,
      left: 10,
      right: 110,
      bottom: 120,
      width: 100,
      height: 100,
      toJSON: () => {},
    }),
    scrollTop: 0,
    scrollLeft: 0,
    scrollHeight: 500,
    scrollWidth: 500,
    clientHeight: 200,
    clientWidth: 200,
    style: { overflow: '' },
    parentElement: null,
    __listeners: listeners,
    ...overrides,
  }
  return el
}

function createWindowMock() {
  const listeners: Record<string, Set<EventListener>> = {}
  return {
    addEventListener: (type: string, fn: EventListener) => {
      if (!listeners[type]) listeners[type] = new Set()
      listeners[type].add(fn)
    },
    removeEventListener: (type: string, fn: EventListener) => {
      listeners[type]?.delete(fn)
    },
    dispatchEvent: (event: Event) => {
      const set = listeners[event.type]
      if (set) {
        for (const fn of set) fn(event)
      }
      return true
    },
    innerWidth: 1024,
    innerHeight: 768,
    scrollX: 0,
    scrollY: 0,
    __listeners: listeners,
  } as any
}

const origWindow = (globalThis as any).window
const origDocument = (globalThis as any).document
const origLocalStorage = (globalThis as any).localStorage
const origFetch = globalThis.fetch
const origIO = (globalThis as any).IntersectionObserver
const origRO = (globalThis as any).ResizeObserver
const origMO = (globalThis as any).MutationObserver
const origHTMLElement = (globalThis as any).HTMLElement
const origSpeech = (globalThis as any).speechSynthesis
const origUtterance = (globalThis as any).SpeechSynthesisUtterance

afterEach(() => {
  if (origWindow !== undefined) (globalThis as any).window = origWindow
  else delete (globalThis as any).window
  if (origDocument !== undefined) (globalThis as any).document = origDocument
  else delete (globalThis as any).document
  if (origLocalStorage !== undefined) (globalThis as any).localStorage = origLocalStorage
  else delete (globalThis as any).localStorage
  globalThis.fetch = origFetch
  if (origIO !== undefined) (globalThis as any).IntersectionObserver = origIO
  else delete (globalThis as any).IntersectionObserver
  if (origRO !== undefined) (globalThis as any).ResizeObserver = origRO
  else delete (globalThis as any).ResizeObserver
  if (origMO !== undefined) (globalThis as any).MutationObserver = origMO
  else delete (globalThis as any).MutationObserver
  if (origHTMLElement !== undefined) (globalThis as any).HTMLElement = origHTMLElement
  else delete (globalThis as any).HTMLElement
  if (origSpeech !== undefined) (globalThis as any).speechSynthesis = origSpeech
  else delete (globalThis as any).speechSynthesis
  if (origUtterance !== undefined) (globalThis as any).SpeechSynthesisUtterance = origUtterance
  else delete (globalThis as any).SpeechSynthesisUtterance
})

describe('DOM composables watch template Ref targets & SSR guard document', () => {
  it('SSR-safe when window and document are undefined across all 21 DOM composables', () => {
    delete (globalThis as any).window
    delete (globalThis as any).document
    const nullRef = ref<HTMLElement | null>(null)
    const el = createEl()

    expect(() => useInfiniteScroll(nullRef, () => {})).not.toThrow()
    expect(() => useIntersectionObserver(nullRef, () => {})).not.toThrow()
    expect(() => useResizeObserver(nullRef, () => {})).not.toThrow()
    expect(() => useFocus(el)).not.toThrow()
    expect(() => useScroll(nullRef)).not.toThrow()
    expect(() => useDraggable(nullRef)).not.toThrow()
    expect(() => useDropZone(nullRef)).not.toThrow()
    expect(() => useElementBounding(nullRef)).not.toThrow()
    expect(() => useElementHover(nullRef)).not.toThrow()
    expect(() => useElementSize(nullRef)).not.toThrow()
    expect(() => useElementVisibility(nullRef)).not.toThrow()
    expect(() => useFocusWithin(nullRef)).not.toThrow()
    expect(() => useMouseInElement(nullRef)).not.toThrow()
    expect(() => useMousePressed(nullRef)).not.toThrow()
    expect(() => useMutationObserver(nullRef, () => {})).not.toThrow()
    expect(() => useParallax(nullRef)).not.toThrow()
    expect(() => useParentElement(nullRef)).not.toThrow()
    expect(() => usePointerLock(nullRef)).not.toThrow()
    expect(() => usePointerSwipe(nullRef)).not.toThrow()
    expect(() => useSwipe(nullRef)).not.toThrow()
    expect(() => useAnimate(nullRef, [])).not.toThrow()
  })

  it('useFocus watches template Ref mounting/swapping and returns { focused, focus, blur }', () => {
    const targetRef = ref<HTMLElement | null>(null)
    const { focused, focus, blur } = useFocus(targetRef)
    expect(focused.value).toBe(false)
    expect(typeof focus).toBe('function')
    expect(typeof blur).toBe('function')

    const el1 = createEl()
    const el2 = createEl()

    targetRef.value = el1
    el1.dispatchEvent({ type: 'focus' } as Event)
    expect(focused.value).toBe(true)

    blur()
    expect(focused.value).toBe(false)
    expect(el1.blur).toHaveBeenCalledTimes(1)

    focus()
    expect(focused.value).toBe(true)
    expect(el1.focus).toHaveBeenCalledTimes(1)

    // Swap element: old listeners detached, new listeners attached
    targetRef.value = el2
    expect(el1.__listeners.focus?.size ?? 0).toBe(0)
    expect(el2.__listeners.focus?.size).toBe(1)

    targetRef.value = null
    expect(focused.value).toBe(false)
  })

  it('useElementHover, useFocusWithin, and useParentElement react when Ref mounts and unmounts', () => {
    const targetRef = ref<HTMLElement | null>(null)
    const hovered = useElementHover(targetRef)
    const { focused } = useFocusWithin(targetRef)
    const parent = useParentElement(targetRef)

    expect(hovered.value).toBe(false)
    expect(focused.value).toBe(false)
    expect(parent.value).toBeNull()

    const parentEl = createEl()
    const childEl = createEl({ parentElement: parentEl })
    targetRef.value = childEl

    expect((parent.value as any)?.__v_raw ?? parent.value).toBe(parentEl)
    childEl.dispatchEvent({ type: 'mouseenter' } as Event)
    expect(hovered.value).toBe(true)
    childEl.dispatchEvent({ type: 'focusin' } as Event)
    expect(focused.value).toBe(true)

    targetRef.value = null
    expect(hovered.value).toBe(false)
    expect(focused.value).toBe(false)
    expect(parent.value).toBeNull()
    expect(childEl.__listeners.mouseenter?.size ?? 0).toBe(0)
  })

  it('observers (Intersection, Resize, Mutation, ElementSize, ElementVisibility, ElementBounding) attach when Ref mounts', () => {
    const win = createWindowMock()
    const observedIO: any[] = []
    const observedRO: any[] = []
    const observedMO: any[] = []
    let ioDisconnected = 0
    let roDisconnected = 0
    let moDisconnected = 0

    class MockIO {
      cb: any
      constructor(cb: any) { this.cb = cb }
      observe(el: any) { observedIO.push({ el, cb: this.cb }) }
      disconnect() { ioDisconnected++ }
    }
    class MockRO {
      cb: any
      constructor(cb: any) { this.cb = cb }
      observe(el: any) { observedRO.push({ el, cb: this.cb }) }
      disconnect() { roDisconnected++ }
    }
    class MockMO {
      cb: any
      constructor(cb: any) { this.cb = cb }
      observe(el: any) { observedMO.push({ el, cb: this.cb }) }
      disconnect() { moDisconnected++ }
    }

    win.IntersectionObserver = MockIO
    win.ResizeObserver = MockRO
    win.MutationObserver = MockMO
    ;(globalThis as any).window = win
    ;(globalThis as any).IntersectionObserver = MockIO
    ;(globalThis as any).ResizeObserver = MockRO
    ;(globalThis as any).MutationObserver = MockMO

    const elRef = ref<HTMLElement | null>(null)
    const io = useIntersectionObserver(elRef, () => {})
    const ro = useResizeObserver(elRef, () => {})
    const mo = useMutationObserver(elRef, () => {})
    const size = useElementSize(elRef)
    const vis = useElementVisibility(elRef)
    const bounds = useElementBounding(elRef)

    expect(observedIO.length).toBe(0)
    expect(observedRO.length).toBe(0)
    expect(observedMO.length).toBe(0)

    const el = createEl()
    elRef.value = el

    expect(observedIO.length).toBe(2) // useIntersectionObserver + useElementVisibility
    expect(observedRO.length).toBe(3) // useResizeObserver + useElementSize + useElementBounding
    expect(observedMO.length).toBe(2) // useMutationObserver + useElementBounding
    expect(bounds.width.value).toBe(100)

    // Trigger visibility & size callbacks
    observedIO[1].cb([{ isIntersecting: true }])
    expect(vis.value).toBe(true)
    observedRO[1].cb([{ contentRect: { width: 320, height: 180 } }])
    expect(size.width.value).toBe(320)
    expect(size.height.value).toBe(180)

    // Detach on null
    elRef.value = null
    expect(ioDisconnected).toBe(2)
    expect(roDisconnected).toBe(3)
    expect(moDisconnected).toBe(2)

    io.stop()
    ro.stop()
    mo.stop()
    size.stop()
  })

  it('useScroll, useInfiniteScroll, useDraggable, useDropZone, useMouseInElement, useMousePressed, useParallax, usePointerSwipe, useSwipe, useAnimate watch Ref mounts', async () => {
    const win = createWindowMock()
    ;(globalThis as any).window = win

    const elRef = ref<HTMLElement | null>(null)
    const loaded = mock(() => {})
    useInfiniteScroll(elRef, loaded, { distance: 50 })
    const scroll = useScroll(elRef)
    const drag = useDraggable(elRef)
    const drop = useDropZone(elRef)
    const mouseIn = useMouseInElement(elRef)
    const pressed = useMousePressed(elRef)
    const parallax = useParallax(elRef)
    const pSwipe = usePointerSwipe(elRef)
    const tSwipe = useSwipe(elRef)

    const mockAnim = {
      pending: false,
      playState: 'running',
      currentTime: 10,
      play: mock(() => {}),
      pause: mock(() => {}),
      reverse: mock(() => {}),
      finish: mock(() => {}),
      cancel: mock(() => {}),
      addEventListener: mock(() => {}),
      removeEventListener: mock(() => {}),
    }
    ;(globalThis as any).HTMLElement = { prototype: { animate: () => {} } }
    const anim = useAnimate(elRef, [{ opacity: 0 }, { opacity: 1 }])

    const el = createEl({
      scrollTop: 280,
      scrollHeight: 500,
      clientHeight: 200,
      animate: mock(() => mockAnim),
    })
    elRef.value = el

    // Infinite scroll + useScroll
    el.dispatchEvent({ type: 'scroll' } as Event)
    expect(loaded).toHaveBeenCalledTimes(1)
    expect(scroll.y.value).toBe(280)

    // Draggable
    el.dispatchEvent({ type: 'pointerdown', clientX: 50, clientY: 50, pointerId: 1 } as any)
    expect(drag.isDragging.value).toBe(true)
    expect(pSwipe.isSwiping.value).toBe(true)
    win.dispatchEvent({ type: 'pointerup', clientX: 120, clientY: 50 } as any)
    expect(drag.isDragging.value).toBe(false)

    // DropZone
    el.dispatchEvent({ type: 'dragenter', preventDefault: () => {} } as any)
    expect(drop.isOverDropZone.value).toBe(true)

    // MouseInElement + Parallax
    win.dispatchEvent({ type: 'mousemove', pageX: 60, pageY: 70, clientX: 60, clientY: 70 } as any)
    expect(mouseIn.isOutside.value).toBe(false)
    expect(parallax.source.value).toBe('mouse')

    // MousePressed
    el.dispatchEvent({ type: 'mousedown' } as Event)
    expect(pressed.pressed.value).toBe(true)

    // Touch swipe
    el.dispatchEvent({ type: 'touchstart', touches: [{ clientX: 0, clientY: 0 }] } as any)
    expect(tSwipe.isSwiping.value).toBe(true)

    // Animate
    expect((anim.animate.value as any)?.__v_raw ?? anim.animate.value).toBe(mockAnim as any)

    // Setting ref back to null cleans up listeners and cancels animation
    elRef.value = null
    expect(mockAnim.cancel).toHaveBeenCalledTimes(1)
    expect(drop.isOverDropZone.value).toBe(false)
    expect(pressed.pressed.value).toBe(false)
  })

  it('usePointerLock watches Ref and unlocks cleanly when locked element unmounts', async () => {
    const docListeners: Record<string, Set<EventListener>> = {}
    const exitPointerLock = mock(() => {})
    const doc: any = {
      pointerLockElement: null,
      addEventListener: (t: string, fn: EventListener) => {
        if (!docListeners[t]) docListeners[t] = new Set()
        docListeners[t].add(fn)
      },
      removeEventListener: (t: string, fn: EventListener) => docListeners[t]?.delete(fn),
      exitPointerLock,
    }
    ;(globalThis as any).document = doc

    const elRef = ref<HTMLElement | null>(null)
    const lockApi = usePointerLock(elRef)
    const el = createEl()
    elRef.value = el
    await lockApi.lock()
    expect(el.requestPointerLock).toHaveBeenCalledTimes(1)

    doc.pointerLockElement = el
    elRef.value = null
    expect(exitPointerLock).toHaveBeenCalledTimes(1)
  })
})

describe('useToast fixes', () => {
  it('enforces maxVisible === 1 without accumulating old toasts and dispose() stops listening', () => {
    const t = useToast(1)
    t.show('first', 'info', 5000)
    expect(t.toasts.value.map(x => x.message)).toEqual(['first'])

    t.show('second', 'success', 5000)
    expect(t.toasts.value.map(x => x.message)).toEqual(['second'])

    t.show('third', 'error', 5000)
    expect(t.toasts.value.map(x => x.message)).toEqual(['third'])

    t.dispose()
    t.show('fourth', 'default', 5000)
    expect(t.toasts.value.map(x => x.message)).toEqual(['third'])
  })
})

describe('useQuery & useMutation concurrency fixes', () => {
  it('invalidate() during in-flight fetch ignores stale response and triggers fresh refetch', async () => {
    const client = createQueryClient()
    let callCount = 0
    let resolveFirst!: (v: string) => void

    const q = useQuery({
      client,
      queryKey: ['items'],
      queryFn: () => {
        callCount++
        if (callCount === 1) {
          return new Promise<string>((resolve) => {
            resolveFirst = resolve
          })
        }
        return Promise.resolve('fresh-post-mutation')
      },
    })

    // First fetch is in flight
    expect(callCount).toBe(1)

    // Invalidate while fetch #1 is still in flight
    const invPromise = client.invalidate(['items'])

    // Now stale fetch #1 resolves with pre-mutation data
    resolveFirst('stale-pre-mutation')
    await invPromise

    expect(callCount).toBe(2)
    expect(q.data.value).toBe('fresh-post-mutation')
    q.unsubscribe()
  })

  it('cancelQueries() aborting an initial fetch resets isLoading to false', async () => {
    const client = createQueryClient()
    const q = useQuery({
      client,
      queryKey: ['cancel-me'],
      queryFn: ({ signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
      }),
    })

    expect(q.isLoading.value).toBe(true)
    expect(q.isFetching.value).toBe(true)

    await client.cancelQueries(['cancel-me'])
    expect(q.isLoading.value).toBe(false)
    expect(q.isFetching.value).toBe(false)
    q.unsubscribe()
  })

  it('useMutation keeps isPending true until all overlapping mutate() calls finish', async () => {
    let resolve1!: (v: string) => void
    let resolve2!: (v: string) => void
    let n = 0

    const m = useMutation({
      mutationFn: () => {
        n++
        if (n === 1) return new Promise<string>(r => { resolve1 = r })
        return new Promise<string>(r => { resolve2 = r })
      },
    })

    const p1 = m.mutateAsync(undefined as any)
    const p2 = m.mutateAsync(undefined as any)
    expect(m.isPending.value).toBe(true)

    resolve1('one')
    await p1
    expect(m.isPending.value).toBe(true) // second mutation still in flight!

    resolve2('two')
    await p2
    expect(m.isPending.value).toBe(false)
  })
})

describe('useAsyncState fixes', () => {
  it('ignores stale earlier responses using generation counter and cancels pending delay', async () => {
    let call = 0
    let resolveSlow!: (v: string) => void

    const asyncState = useAsyncState(
      () => {
        call++
        if (call === 1) return new Promise<string>(r => { resolveSlow = r })
        return Promise.resolve('fast-new')
      },
      'init',
      { immediate: false },
    )

    const p1 = asyncState.execute()
    const p2 = asyncState.execute()
    await p2
    expect(asyncState.state.value).toBe('fast-new')
    expect(asyncState.isLoading.value).toBe(false)

    // Slow first call resolves after newer call already won
    resolveSlow('stale-old')
    await p1
    expect(asyncState.state.value).toBe('fast-new')
  })
})

describe('useFetch fixes', () => {
  it('handles 204 No Content, 304, empty bodies, and non-JSON error pages without SyntaxError', async () => {
    globalThis.fetch = (async () => new Response(null, { status: 204 })) as any
    const r204 = await useFetch('/api/delete').delete().json()
    expect(r204.error.value).toBeNull()
    expect(r204.data.value).toBeNull()

    globalThis.fetch = (async () => new Response('<html>502 Bad Gateway</html>', { status: 502 })) as any
    const r502 = await useFetch('/api/fail').get().json()
    expect(r502.data.value).toBeNull()
    expect(r502.error.value).toBe('<html>502 Bad Gateway</html>')
    expect(r502.error.value instanceof SyntaxError).toBe(false)
  })

  it('does not store AbortError as a user-facing error on abort()', async () => {
    globalThis.fetch = ((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('The operation was aborted.')
        err.name = 'AbortError'
        reject(err)
      })
    })) as any

    const req = useFetch('/api/slow').get().json()
    req.abort()
    await req
    expect(req.error.value).toBeNull()
    expect(req.isFetching.value).toBe(false)
  })
})

describe('useOptimistic fixes', () => {
  it('does not commit or invoke onSuccess after rollbackAll()', async () => {
    const base = ref(['a'])
    const onSuccess = mock(() => {})
    const opt = useOptimistic(base, (list, item: string) => [...list, item])

    let resolveMutation!: (v: string) => void
    const p = opt.mutate('b', () => new Promise<string>(r => { resolveMutation = r }), { onSuccess })
    expect(opt.state.value).toEqual(['a', 'b'])

    opt.rollbackAll()
    expect(opt.state.value).toEqual(['a'])

    resolveMutation('server-ok')
    await p

    expect(base.value).toEqual(['a'])
    expect(opt.state.value).toEqual(['a'])
    expect(onSuccess).not.toHaveBeenCalled()
  })
})

describe('usePrefetch fixes', () => {
  it('aborts previous controller on concurrent prefetch(true) with queryKey and ignores AbortError', async () => {
    const client = createQueryClient()
    const onError = mock(() => {})
    const signals: AbortSignal[] = []
    let n = 0

    const pf = usePrefetch(
      ({ signal }) => {
        signals.push(signal)
        const id = ++n
        if (id === 1) {
          return new Promise<string>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
          })
        }
        return Promise.resolve('second-result')
      },
      { queryKey: ['pf-key'], client, onError },
    )

    const p1 = pf.prefetch(true)
    const p2 = pf.prefetch(true)

    expect(signals[0]?.aborted).toBe(true)
    expect(signals[1]?.aborted).toBe(false)

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toBeUndefined()
    expect(r2).toBe('second-result')
    expect(pf.data.value).toBe('second-result')
    expect(pf.error.value).toBeNull()
    expect(pf.isPrefetching.value).toBe(false)
    expect(onError).not.toHaveBeenCalled()
  })
})

describe('useForm fixes', () => {
  it('prevents double-submit, recomputes isDirty, clears form error on resubmit, deep-clones reset, and reads checkbox checked', async () => {
    let submitCalls = 0
    let resolveFirstSubmit!: () => void
    let shouldFail = true

    const form = useForm({
      initialValues: {
        name: 'Alice',
        agree: false,
        nested: { tags: ['a'] },
      },
      onSubmit: async () => {
        submitCalls++
        if (submitCalls === 1) {
          await new Promise<void>(r => { resolveFirstSubmit = r })
          if (shouldFail) throw new Error('Server 500')
        }
      },
    })

    // isDirty recomputes back to false when reverted
    form.setValue('name', 'Bob')
    expect(form.isDirty.value).toBe(true)
    form.setValue('name', 'Alice')
    expect(form.isDirty.value).toBe(false)

    // Checkbox inputProps().onInput reads target.checked
    form.field('agree').inputProps().onInput({ target: { type: 'checkbox', checked: true, value: 'on' } })
    expect(form.values.value.agree).toBe(true)
    form.field('agree').inputProps().onInput({ target: { type: 'checkbox', checked: false, value: 'on' } })
    expect(form.values.value.agree).toBe(false)

    // Deep clone on reset
    form.values.value.nested.tags.push('mutated')
    form.reset()
    expect(form.values.value.nested.tags).toEqual(['a'])

    // Double-submit guard
    const s1 = form.handleSubmit()
    const s2 = form.handleSubmit()
    expect(submitCalls).toBe(1)
    resolveFirstSubmit()
    await Promise.all([s1, s2])
    expect(form.errors.value.form).toBe('Server 500')

    // Resubmit clears prior 'form' error
    shouldFail = false
    await form.handleSubmit()
    expect(submitCalls).toBe(2)
    expect(form.errors.value.form).toBeUndefined()
  })
})

describe('useScrollLock, useColorMode, onClickOutside, onKeyStroke, useReadAloud, useUrlSearchParams fixes', () => {
  it('useScrollLock reference-counts nested overlays closing out-of-order', () => {
    const body = createEl({ style: { overflow: 'auto' } })
    const lockA = useScrollLock(body)
    const lockB = useScrollLock(body)

    lockA.value = true
    expect(body.style.overflow).toBe('hidden')

    lockB.value = true
    expect(body.style.overflow).toBe('hidden')

    // Modal A closes before Modal B: scroll MUST stay locked
    lockA.value = false
    expect(body.style.overflow).toBe('hidden')

    // Modal B closes last: original overflow restored
    lockB.value = false
    expect(body.style.overflow).toBe('auto')
  })

  it('useColorMode survives throwing localStorage and skips empty class names', () => {
    const classList = {
      classes: new Set<string>(),
      add(c: string) {
        if (!c) throw new SyntaxError('Empty token')
        this.classes.add(c)
      },
      remove(c: string) {
        if (!c) throw new SyntaxError('Empty token')
        this.classes.delete(c)
      },
    }
    ;(globalThis as any).document = { documentElement: { classList, setAttribute: () => {} } }
    ;(globalThis as any).localStorage = {
      getItem: () => { throw new Error('SecurityError') },
      setItem: () => { throw new Error('QuotaExceededError') },
    }

    expect(() => {
      const cm = useColorMode({ initialValue: 'light', modes: { light: '', dark: 'dark' } })
      cm.store.value = 'dark'
      expect(classList.classes.has('dark')).toBe(true)
      cm.store.value = 'light'
      expect(classList.classes.has('dark')).toBe(false)
    }).not.toThrow()
  })

  it('useReadAloud chunks long sentences > 220 chars across word boundaries without truncating', () => {
    const spoken: string[] = []
    class MockUtterance {
      text: string
      lang = ''
      rate = 1
      pitch = 1
      onend: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(text: string) { this.text = text }
    }
    ;(globalThis as any).SpeechSynthesisUtterance = MockUtterance
    ;(globalThis as any).speechSynthesis = {
      cancel: () => {},
      speak: (u: MockUtterance) => {
        spoken.push(u.text)
        u.onend?.()
      },
    }

    const words = Array.from({ length: 80 }, (_, i) => `word${i}`)
    const longSentence = `${words.join(' ')}.`
    expect(longSentence.length).toBeGreaterThan(400)

    const reader = useReadAloud({ chunkLength: 100 })
    expect(reader.speak(longSentence)).toBe(true)
    expect(spoken.length).toBeGreaterThan(3)
    for (const chunk of spoken)
      expect(chunk.length).toBeLessThanOrEqual(100)
    expect(spoken.join(' ')).toBe(longSentence)
  })

  it('useUrlSearchParams preserves location.hash in history mode', () => {
    const replaceState = mock((_state: any, _title: string, url: string) => url)
    ;(globalThis as any).window = {
      location: { pathname: '/docs/guide', search: '?page=1', hash: '#install' },
      history: { state: null, replaceState },
      addEventListener: () => {},
      removeEventListener: () => {},
    }

    const sp = useUrlSearchParams('history')
    sp.set('tab', 'bun')
    expect(replaceState).toHaveBeenLastCalledWith(null, '', '/docs/guide?page=1&tab=bun#install')

    sp.delete('page')
    sp.delete('tab')
    expect(replaceState).toHaveBeenLastCalledWith(null, '', '/docs/guide#install')
  })

  it('onClickOutside and onKeyStroke attach and clean up cleanly', () => {
    const win = createWindowMock()
    ;(globalThis as any).window = win
    const box = createEl()
    const outside = mock(() => {})
    const keyHit = mock(() => {})

    const stopClick = onClickOutside(box, outside)
    const stopKey = onKeyStroke('Escape', keyHit)

    win.dispatchEvent({ type: 'pointerdown', target: createEl() } as any)
    win.dispatchEvent({ type: 'keydown', key: 'Escape' } as any)
    expect(outside).toHaveBeenCalledTimes(1)
    expect(keyHit).toHaveBeenCalledTimes(1)

    stopClick()
    stopKey()
    win.dispatchEvent({ type: 'pointerdown', target: createEl() } as any)
    win.dispatchEvent({ type: 'keydown', key: 'Escape' } as any)
    expect(outside).toHaveBeenCalledTimes(1)
    expect(keyHit).toHaveBeenCalledTimes(1)
  })
})

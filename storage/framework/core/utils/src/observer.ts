/**
 * ResizeObserver polyfill (resize-observer-polyfill replacement)
 *
 * Note: Modern browsers all support ResizeObserver natively now.
 * This provides a simple fallback for older browsers.
 */

export interface ResizeObserverSize {
  readonly inlineSize: number
  readonly blockSize: number
}

export interface ResizeObserverEntry {
  readonly target: Element
  readonly contentRect: DOMRectReadOnly
  readonly borderBoxSize: ReadonlyArray<ResizeObserverSize>
  readonly contentBoxSize: ReadonlyArray<ResizeObserverSize>
  readonly devicePixelContentBoxSize: ReadonlyArray<ResizeObserverSize>
}

export type ResizeObserverCallback = (
  entries: ResizeObserverEntry[],
  observer: ResizeObserver,
) => void

/**
 * Check if ResizeObserver is supported natively
 */
export function isResizeObserverSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.ResizeObserver === 'function'
}

/**
 * Get ResizeObserver (native or polyfill)
 *
 * Modern browsers all support ResizeObserver, but this provides a fallback
 */
/**
 * The native `ResizeObserver`, or a polyfill constructor with the same shape.
 *
 * Typed as the constructor rather than `any`: the polyfill below already
 * declares `implements ResizeObserver`, so both branches genuinely satisfy it
 * and nothing had to be given up to say so. `any` here spread to the
 * `ResizeObserver` export beneath, so every consumer of the polyfill lost
 * `observe` / `unobserve` / `disconnect` checking.
 */
export function getResizeObserver(): new (_callback: ResizeObserverCallback) => ResizeObserver {
  if (isResizeObserverSupported()) {
    return window.ResizeObserver
  }

  // Simple polyfill for older browsers
  return class ResizeObserverPolyfill implements ResizeObserver {
    private observedElements = new Map<Element, { width: number, height: number } | undefined>()
    private pending: { cancel?: () => void } | null = null
    /** Guards non-standard synchronous rAF implementations from recursive scheduling. */
    private scheduling = false

    constructor(private callback: ResizeObserverCallback) {}

    observe(target: Element): void {
      if (this.observedElements.has(target)) return

      this.observedElements.set(target, undefined)
      this.scheduleCheck()
    }

    unobserve(target: Element): void {
      this.observedElements.delete(target)
      if (this.observedElements.size === 0) this.cancelCheck()
    }

    disconnect(): void {
      this.observedElements.clear()
      this.cancelCheck()
    }

    private cancelCheck(): void {
      const pending = this.pending
      this.pending = null
      pending?.cancel?.()
    }

    private scheduleCheck(): void {
      if (this.pending || this.scheduling || this.observedElements.size === 0) return

      const pending: { cancel?: () => void } = {}
      this.pending = pending
      this.scheduling = true
      const run = () => {
        if (this.pending !== pending) return

        this.pending = null
        try { this.check() }
        finally { this.scheduleCheck() }
      }

      try {
        if (typeof requestAnimationFrame === 'function') {
          const id = requestAnimationFrame(run)
          pending.cancel = () => cancelAnimationFrame(id)
        }
        else {
          const id = setTimeout(run, 16)
          pending.cancel = () => clearTimeout(id)
        }
      }
      catch (error) {
        if (this.pending === pending) this.pending = null
        throw error
      }
      finally { this.scheduling = false }
    }

    private check(): void {
      const entries: ResizeObserverEntry[] = []

      for (const [element, previous] of this.observedElements) {
        const rect = element.getBoundingClientRect()
        if (previous && previous.width === rect.width && previous.height === rect.height) continue

        this.observedElements.set(element, { width: rect.width, height: rect.height })
        entries.push({
          target: element,
          contentRect: rect,
          borderBoxSize: [{ inlineSize: rect.width, blockSize: rect.height }],
          contentBoxSize: [{ inlineSize: rect.width, blockSize: rect.height }],
          devicePixelContentBoxSize: [{ inlineSize: rect.width, blockSize: rect.height }],
        })
      }

      if (entries.length > 0) this.callback(entries, this)
    }
  }
}

/**
 * Create a resize observer with automatic cleanup
 *
 * @example
 * ```ts
 * const cleanup = createResizeObserver((entries) => {
 *   for (const entry of entries) {
 *     console.log('Element resized:', entry.target)
 *   }
 * }, element)
 *
 * // Later, clean up
 * cleanup()
 * ```
 */
export function createResizeObserver(
  callback: ResizeObserverCallback,
  target: Element | Element[],
): () => void {
  const Observer = getResizeObserver()
  const observer = new Observer(callback)

  const targets = Array.isArray(target) ? target : [target]

  for (const element of targets) {
    observer.observe(element)
  }

  return () => {
    observer.disconnect()
  }
}

/**
 * Observe element size changes
 *
 * @example
 * ```ts
 * const stop = observeElementSize(element, (entry) => {
 *   console.log('Size:', entry.contentRect.width, entry.contentRect.height)
 * })
 *
 * // Stop observing
 * stop()
 * ```
 */
export function observeElementSize(
  element: Element,
  callback: (entry: ResizeObserverEntry) => void,
): () => void {
  return createResizeObserver((entries) => {
    const entry = entries.find(e => e.target === element)

    if (entry) {
      callback(entry)
    }
  }, element)
}

// Export the native ResizeObserver if available, or the polyfill
export const ResizeObserver: new (_callback: ResizeObserverCallback) => ResizeObserver = getResizeObserver()
export default ResizeObserver

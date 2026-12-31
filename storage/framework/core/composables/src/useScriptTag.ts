import type { Ref } from '@stacksjs/stx'
import { onUnmounted, ref } from '@stacksjs/stx'

export interface UseScriptTagOptions {
  /** Load the script immediately. Default: true */
  immediate?: boolean
  /** Script type attribute. Default: 'text/javascript' */
  type?: string
  /** Whether to add async attribute */
  async?: boolean
  /** Whether to add defer attribute */
  defer?: boolean
  /** crossOrigin attribute */
  crossOrigin?: string
  /** referrerPolicy attribute */
  referrerPolicy?: string
  /** Remove the script tag on unmount. Default: true */
  manual?: boolean
  /** Custom attributes */
  attrs?: Record<string, string>
}

export interface UseScriptTagReturn {
  scriptTag: Ref<HTMLScriptElement | null>
  load: () => Promise<HTMLScriptElement>
  unload: () => void
}

/**
 * Inject a script tag into the document.
 */
export function useScriptTag(
  src: string,
  onLoaded?: (el: HTMLScriptElement) => void,
  options: UseScriptTagOptions = {},
): UseScriptTagReturn {
  const {
    immediate = true,
    type = 'text/javascript',
    manual = false,
    attrs = {},
  } = options

  const scriptTag = ref<HTMLScriptElement | null>(null) as Ref<HTMLScriptElement | null>
  let activeCleanup: (() => void) | null = null

  function unload(): void {
    activeCleanup?.()
    activeCleanup = null

    if (scriptTag.value) {
      scriptTag.value.remove()
      scriptTag.value = null
    }
  }

  function load(): Promise<HTMLScriptElement> {
    return new Promise<HTMLScriptElement>((resolve, reject) => {
      if (typeof document === 'undefined') {
        reject(new Error('Document is not available'))
        return
      }

      // Clean up any previously injected script tag before creating a new one
      unload()

      const el = document.createElement('script')
      el.type = type
      el.src = src

      if (options.async) el.async = true
      if (options.defer) el.defer = true
      if (options.crossOrigin) el.crossOrigin = options.crossOrigin
      if (options.referrerPolicy) el.referrerPolicy = options.referrerPolicy

      for (const [key, value] of Object.entries(attrs))
        el.setAttribute(key, value)

      const onLoad = (): void => {
        detach()
        if (scriptTag.value !== el) return

        onLoaded?.(el)
        resolve(el)
      }

      const onError = (event: Event): void => {
        detach()
        if (scriptTag.value === el)
          scriptTag.value = null
        el.remove()
        reject(event)
      }

      const detach = (): void => {
        el.removeEventListener('load', onLoad)
        el.removeEventListener('error', onError)
        if (activeCleanup === detach)
          activeCleanup = null
      }

      activeCleanup = detach
      el.addEventListener('load', onLoad)
      el.addEventListener('error', onError)

      scriptTag.value = el
      document.head.appendChild(el)
    })
  }

  if (immediate)
    load().catch(() => {})

  if (!manual) {
    try {
      onUnmounted(() => unload())
    }
    catch {
      // Not in a component context
    }
  }

  return { scriptTag, load, unload }
}

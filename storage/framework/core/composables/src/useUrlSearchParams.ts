import type { Ref } from '@stacksjs/stx'
import { onUnmounted, ref } from '@stacksjs/stx'
import { defaultWindow } from './_shared'

export interface UseUrlSearchParamsOptions<T extends Record<string, string> = Record<string, string>> {
  /**
   * Initial parameter values.
   */
  initialValue?: T
}

export interface UseUrlSearchParamsReturn {
  /** Reactive record of all current search params. */
  params: Ref<Record<string, string>>
  /** Get a specific param value. */
  get: (key: string) => string | null
  /** Set a specific param value. */
  set: (key: string, value: string) => void
  /** Delete a specific param. */
  delete: (key: string) => void
}

/**
 * Reactive URL search params.
 * Reads and writes query string parameters reactively.
 *
 * @param mode - 'history' for URL search params, 'hash' for hash-based params
 * @param options - Configuration options
 */
export function useUrlSearchParams<T extends Record<string, string> = Record<string, string>>(
  mode: 'history' | 'hash' = 'history',
  options?: UseUrlSearchParamsOptions<T>,
): UseUrlSearchParamsReturn {
  const win = defaultWindow()
  const { initialValue } = options ?? {}

  const FORBIDDEN_PARAM_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

  function readParams(): Record<string, string> {
    const result = Object.create(null) as Record<string, string>

    if (initialValue) {
      for (const [key, value] of Object.entries(initialValue)) {
        if (!FORBIDDEN_PARAM_KEYS.has(key))
          result[key] = value
      }
    }

    if (!win)
      return result

    let search = ''

    if (mode === 'hash') {
      const hash = win.location.hash
      const idx = hash.indexOf('?')
      search = idx >= 0 ? hash.slice(idx + 1) : ''
    }
    else {
      search = win.location.search.slice(1)
    }

    const searchParams = new URLSearchParams(search)
    searchParams.forEach((value, key) => {
      if (!FORBIDDEN_PARAM_KEYS.has(key))
        result[key] = value
    })

    return result
  }

  const params = ref<Record<string, string>>(readParams())

  function writeParams(): void {
    if (!win)
      return

    const searchParams = new URLSearchParams()

    for (const [key, value] of Object.entries(params.value)) {
      if (value !== undefined && value !== null && value !== '') {
        searchParams.set(key, value)
      }
    }

    const query = searchParams.toString()

    if (mode === 'hash') {
      const basePath = win.location.hash.split('?')[0] || '#'
      win.location.hash = query ? `${basePath}?${query}` : basePath
    }
    else {
      const hash = win.location.hash || ''
      const url = query
        ? `${win.location.pathname}?${query}${hash}`
        : `${win.location.pathname}${hash}`
      win.history.replaceState(win.history.state, '', url)
    }
  }

  function get(key: string): string | null {
    return Object.hasOwn(params.value, key) ? params.value[key] ?? null : null
  }

  function set(key: string, value: string): void {
    if (FORBIDDEN_PARAM_KEYS.has(key))
      return

    const current = Object.assign(Object.create(null) as Record<string, string>, params.value)
    current[key] = value
    params.value = current
    writeParams()
  }

  function del(key: string): void {
    if (FORBIDDEN_PARAM_KEYS.has(key))
      return

    const current = Object.assign(Object.create(null) as Record<string, string>, params.value)
    delete current[key]
    params.value = current
    writeParams()
  }

  // Listen for popstate to update params
  if (win && typeof win.addEventListener === 'function') {
    const onPopState = () => {
      params.value = readParams()
    }

    const onHashChange = () => {
      if (mode === 'hash') {
        params.value = readParams()
      }
    }

    win.addEventListener('popstate', onPopState)
    win.addEventListener('hashchange', onHashChange)

    try {
      onUnmounted(() => {
        win.removeEventListener('popstate', onPopState)
        win.removeEventListener('hashchange', onHashChange)
      })
    }
    catch {
      // Not in a component setup context
    }
  }

  return {
    params,
    get,
    set,
    delete: del,
  }
}

import type { Ref } from '@stacksjs/stx'
import { onUnmounted, ref } from '@stacksjs/stx'

/**
 * Result of a terminal `.json()` call. Generic over the success body
 * `T` (stacksjs/stacks#1924) so `data.value` is typed instead of
 * `any`. `error` stays `unknown` — it can be a parsed error body OR a
 * thrown network error, so the caller should narrow before use.
 */
export interface UseFetchResult<T = unknown> {
  data: Ref<T | null>
  error: Ref<unknown>
  isFetching: Ref<boolean>
  abort: () => void
  then: (resolve: (value: { data: Ref<T | null>, error: Ref<unknown> }) => void) => Promise<void>
}

export interface FetchBuilder<T = unknown> {
  get: () => FetchBuilder<T>
  post: (body?: string) => FetchBuilder<T>
  patch: (body?: string) => FetchBuilder<T>
  put: (body?: string) => FetchBuilder<T>
  delete: () => FetchBuilder<T>
  json: <R = T>() => UseFetchResult<R>
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object')
    return false

  return (err as { name?: unknown }).name === 'AbortError'
}

/**
 * Chainable reactive fetch composable. Pass the expected success body
 * shape as the type argument to get a typed `data.value`.
 */
export function useFetch<T = unknown>(url: string, defaultOptions?: RequestInit): FetchBuilder<T> {
  let method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' = 'GET'
  let body: string | undefined

  const builder: FetchBuilder<T> = {
    get() {
      method = 'GET'
      body = undefined
      return builder
    },
    post(b?: string) {
      method = 'POST'
      body = b
      return builder
    },
    patch(b?: string) {
      method = 'PATCH'
      body = b
      return builder
    },
    put(b?: string) {
      method = 'PUT'
      body = b
      return builder
    },
    delete() {
      method = 'DELETE'
      body = undefined
      return builder
    },
    json<R = T>(): UseFetchResult<R> {
      const data = ref<R | null>(null)
      const error = ref<unknown>(null)
      const isFetching = ref(true)

      const controller = new AbortController()
      const externalSignal = defaultOptions?.signal
      const onExternalAbort = (): void => {
        controller.abort()
      }

      if (externalSignal) {
        if (externalSignal.aborted)
          controller.abort()
        else
          externalSignal.addEventListener('abort', onExternalAbort, { once: true })
      }

      const abort = (): void => {
        if (!controller.signal.aborted)
          controller.abort()
      }

      try {
        onUnmounted(abort)
      }
      catch {
        // Not in a component context
      }

      const mergedHeaders = new Headers(defaultOptions?.headers)
      if (!mergedHeaders.has('Accept'))
        mergedHeaders.set('Accept', 'application/json')

      const init: RequestInit = {
        ...defaultOptions,
        method,
        headers: mergedHeaders,
        signal: controller.signal,
      }

      if (body && method !== 'GET' && method !== 'DELETE') {
        if (!mergedHeaders.has('Content-Type'))
          mergedHeaders.set('Content-Type', 'application/json')
        init.body = body
      }

      const result = { data, error }
      const fetchPromise = fetch(url, init)
        .then(async (response) => {
          if (controller.signal.aborted)
            return

          // 204 No Content, 205 Reset Content, 304 Not Modified have no body
          if (response.status === 204 || response.status === 205 || response.status === 304) {
            if (response.ok)
              data.value = null
            else
              error.value = new Error(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`)
            return
          }

          const rawText = await response.text()
          if (controller.signal.aborted)
            return

          if (rawText.trim() === '') {
            if (response.ok)
              data.value = null
            else
              error.value = new Error(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`)
            return
          }

          let parsed: unknown
          let parsedOk = false

          try {
            parsed = JSON.parse(rawText)
            parsedOk = true
          }
          catch {
            parsedOk = false
          }

          if (response.ok) {
            if (parsedOk) {
              data.value = parsed as R
            }
            else {
              error.value = new Error(`Invalid JSON response (HTTP ${response.status})`)
            }
          }
          else {
            error.value = parsedOk ? parsed : rawText
          }
        })
        .catch((e) => {
          if (controller.signal.aborted || isAbortError(e))
            return

          error.value = e
        })
        .finally(() => {
          if (externalSignal)
            externalSignal.removeEventListener('abort', onExternalAbort)
          isFetching.value = false
        })

      return {
        data,
        error,
        isFetching,
        abort,
        then(resolve) {
          return fetchPromise.then(() => resolve(result))
        },
      }
    },
  }

  return builder
}

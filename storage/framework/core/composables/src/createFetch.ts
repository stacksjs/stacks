import type { FetchBuilder } from './useFetch'
import { useFetch } from './useFetch'

export interface CreateFetchOptions {
  /** Base URL prepended to all requests */
  baseUrl?: string
  /** Default options for all requests */
  options?: RequestInit
}

/**
 * Create a pre-configured useFetch instance with a base URL and default options.
 *
 * @example
 * ```ts
 * const useMyFetch = createFetch({ baseUrl: '/api' })
 * const { data, error } = await useMyFetch('/users').get().json()
 * ```
 */
export function createFetch(config: CreateFetchOptions = {}): <T = unknown>(url: string, requestOptions?: RequestInit) => FetchBuilder<T> {
  const { baseUrl = '', options } = config

  // Generic preserved at the call site: `useMyFetch<Post[]>('/posts')`
  // threads `Post[]` through to `data.value` (stacksjs/stacks#1924).
  return function <T = unknown>(url: string, requestOptions?: RequestInit): FetchBuilder<T> {
    const fullUrl = baseUrl ? `${baseUrl.replace(/\/$/, '')}/${url.replace(/^\//, '')}` : url
    const mergedOptions: RequestInit | undefined = options || requestOptions
      ? {
          ...options,
          ...requestOptions,
          headers: (() => {
            const h = new Headers(options?.headers)

            if (requestOptions?.headers) {
              new Headers(requestOptions.headers).forEach((value, key) => h.set(key, value))
            }

            return h
          })(),
        }
      : undefined
    return useFetch<T>(fullUrl, mergedOptions)
  }
}

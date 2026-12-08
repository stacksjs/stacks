import { resolveApiBaseUrl } from './api-url'
/**
 * API Client for Dashboard
 *
 * Provides a fetch wrapper with authentication, credentials, CSRF protection,
 * timeouts, and normalized error handling via `dashboardApi()`.
 */

import { dashboardApi } from './dashboard-api'

function getBaseUrl(): string {
  return resolveApiBaseUrl()
}

function requestUrl(endpoint: string): string {
  const currentBaseUrl = getBaseUrl()
  if (/^https?:\/\//i.test(currentBaseUrl))
    return `${currentBaseUrl}${endpoint}`

  throw new DashboardApiEnvironmentError(endpoint, currentBaseUrl)
}

export class DashboardApiEnvironmentError extends Error {
  readonly endpoint: string

  constructor(endpoint: string, resolvedBaseUrl = getBaseUrl()) {
    super(
      `The dashboard API client cannot request "${endpoint}" here: it needs an absolute base URL and resolved "${resolvedBaseUrl}". `
      + `This client runs in the browser. Server-side code should use the ORM or an action instead.`,
    )
    this.name = 'DashboardApiEnvironmentError'
    this.endpoint = endpoint
  }
}

export interface ApiResponse<T> {
  data: T
  message?: string
}

export interface ApiError {
  message: string
  errors?: Record<string, string[]>
}

export async function get<T>(endpoint: string): Promise<T> {
  return dashboardApi<T>(requestUrl(endpoint), { method: 'GET' })
}

export async function post<T>(endpoint: string, body?: unknown): Promise<T> {
  return dashboardApi<T>(requestUrl(endpoint), {
    method: 'POST',
    ...(body !== undefined ? { body } : {}),
  })
}

export async function put<T>(endpoint: string, body?: unknown): Promise<T> {
  return dashboardApi<T>(requestUrl(endpoint), {
    method: 'PUT',
    ...(body !== undefined ? { body } : {}),
  })
}

export async function patch<T>(endpoint: string, body?: unknown): Promise<T> {
  return dashboardApi<T>(requestUrl(endpoint), {
    method: 'PATCH',
    ...(body !== undefined ? { body } : {}),
  })
}

export async function del<T>(endpoint: string): Promise<T> {
  return dashboardApi<T>(requestUrl(endpoint), { method: 'DELETE' })
}

export function createResource<T>(basePath: string) {
  return {
    list: () => get<ApiResponse<T[]>>(basePath),
    get: (id: string | number) => get<ApiResponse<T>>(`${basePath}/${encodeURIComponent(String(id))}`),
    create: (data: Partial<T>) => post<ApiResponse<T>>(basePath, data),
    update: (id: string | number, data: Partial<T>) => put<ApiResponse<T>>(`${basePath}/${encodeURIComponent(String(id))}`, data),
    patch: (id: string | number, data: Partial<T>) => patch<ApiResponse<T>>(`${basePath}/${encodeURIComponent(String(id))}`, data),
    delete: (id: string | number) => del<ApiResponse<void>>(`${basePath}/${encodeURIComponent(String(id))}`),
  }
}

export function useApi() {
  return {
    get,
    post,
    put,
    patch,
    delete: del,
    createResource,
    get baseUrl(): string {
      return getBaseUrl()
    },
  }
}

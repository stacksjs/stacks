import { useStorage } from '@stacksjs/browser/composables/useStorage'
import { resolveApiBaseUrl } from '../api-url'
import { dashboardApi } from '../dashboard-api'
import { pushToast } from '../toasts'

interface CommerceRecord {
  id?: number | string
}

interface CommerceResourceOptions {
  /** Endpoint path relative to `resolveApiBaseUrl()`, e.g. `/commerce/orders`. */
  endpoint: string
  /** Storage key for `useStorage`. */
  storageKey: string
  /** Singular resource label for toasts, e.g. `'order'`. */
  singular: string
  /** Plural resource label for toasts, e.g. `'orders'`. */
  plural: string
}

function unwrapList<T>(payload: unknown): T[] {
  if (Array.isArray(payload))
    return payload as T[]
  if (payload && typeof payload === 'object' && Array.isArray((payload as { data?: unknown }).data))
    return (payload as { data: T[] }).data
  return []
}

function unwrapItem<T>(payload: unknown): T | null {
  if (!payload || typeof payload !== 'object')
    return null
  if ('data' in payload && (payload as { data?: unknown }).data && typeof (payload as { data?: unknown }).data === 'object')
    return (payload as { data: T }).data
  return payload as T
}

export function createCommerceResource<TRecord extends CommerceRecord, TCreate = TRecord>(
  options: CommerceResourceOptions,
) {
  const items = useStorage<TRecord[]>(options.storageKey, [])
  const baseURL = resolveApiBaseUrl()
  const path = `${baseURL}${options.endpoint}`

  async function fetchAll(): Promise<TRecord[]> {
    try {
      const raw = await dashboardApi<unknown>(path)
      const list = unwrapList<TRecord>(raw)
      items.value = list
      return list
    }
    catch (error) {
      pushToast('error', `Couldn't load ${options.plural}`, { detail: String(error) })
      return items.value
    }
  }

  async function create(payload: TCreate): Promise<TRecord | null> {
    try {
      const raw = await dashboardApi<unknown>(path, {
        method: 'POST',
        body: payload,
      })
      const created = unwrapItem<TRecord>(raw)
      if (created) {
        items.value = [...items.value, created]
        pushToast('success', `${options.singular.charAt(0).toUpperCase()}${options.singular.slice(1)} created`)
        return created
      }
      return null
    }
    catch (error) {
      pushToast('error', `Failed to create ${options.singular}`, { detail: String(error) })
      return null
    }
  }

  async function updateById<TPayload = TRecord>(id: number | string, payload: TPayload): Promise<TRecord | null> {
    try {
      const raw = await dashboardApi<unknown>(`${path}/${encodeURIComponent(String(id))}`, {
        method: 'PATCH',
        body: payload,
      })
      const updated = unwrapItem<TRecord>(raw)
      if (updated) {
        items.value = items.value.map(item => item.id === id ? updated : item)
        pushToast('success', `${options.singular.charAt(0).toUpperCase()}${options.singular.slice(1)} updated`)
        return updated
      }
      return null
    }
    catch (error) {
      pushToast('error', `Failed to update ${options.singular}`, { detail: String(error) })
      return null
    }
  }

  async function update(record: TRecord): Promise<TRecord | null> {
    return await updateById(record.id ?? '', record)
  }

  async function remove(id: number | string): Promise<boolean> {
    try {
      await dashboardApi<unknown>(`${path}/${encodeURIComponent(String(id))}`, {
        method: 'DELETE',
      })
      items.value = items.value.filter(item => item.id !== id)
      pushToast('success', `${options.singular.charAt(0).toUpperCase()}${options.singular.slice(1)} deleted`)
      return true
    }
    catch (error) {
      pushToast('error', `Failed to delete ${options.singular}`, { detail: String(error) })
      return false
    }
  }

  return { items, fetchAll, create, update, updateById, remove }
}

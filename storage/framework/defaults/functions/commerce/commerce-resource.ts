import { useStorage } from '@stacksjs/browser/composables/useStorage'
import { resolveApiBaseUrl } from '../api-url'
import { dashboardApi } from '../dashboard-api'
import { readEveryPage } from '../dashboard-list'
import { pushToast } from '../toasts'

interface CommerceRecord {
  id?: number | string
}

interface CommerceResourceOptions {
  storageKey: string
  singular: string
  plural: string
}

type ResourceLocation = { endpoint: string } | { path: string, paged?: boolean }

function validId(id: unknown): id is string | number {
  return typeof id === 'number'
    ? Number.isSafeInteger(id) && id > 0
    : typeof id === 'string' && !!id.trim() && id !== '.' && id !== '..'
}

function isRow(value: unknown): value is CommerceRecord {
  return !!value && typeof value === 'object' && 'id' in value && validId(value.id)
}

function checkSuccess(payload: unknown): void {
  if (payload === false || (payload && typeof payload === 'object' && (
    ('success' in payload && payload.success === false)
    || ('error' in payload && payload.error)
  )))
    throw new Error('The server rejected the request')
}

function unwrapItem<T>(payload: unknown): T {
  checkSuccess(payload)
  const row = payload && typeof payload === 'object' && 'data' in payload && !isRow(payload)
    ? payload.data
    : payload
  if (!isRow(row))
    throw new TypeError('The server did not return a saved record')
  return row as T
}

function unwrapList<T>(payload: unknown): T[] {
  checkSuccess(payload)
  const list = payload && typeof payload === 'object' && 'data' in payload ? payload.data : payload
  if (!Array.isArray(list) || !list.every(isRow))
    throw new TypeError('The server did not return a list of records')
  return list as T[]
}

export function createCommerceResource<TRecord extends CommerceRecord, TCreate = TRecord>(
  options: CommerceResourceOptions & ResourceLocation,
) {
  const items = useStorage<TRecord[]>(options.storageKey, [])
  const dashboard = 'path' in options
  const path = dashboard ? options.path : `${resolveApiBaseUrl()}${options.endpoint}`
  // A successful mutation invalidates any snapshot requested before it.
  let revision = 0

  function notify(action: string): void {
    if (!dashboard)
      pushToast('success', `${options.singular.charAt(0).toUpperCase()}${options.singular.slice(1)} ${action}`)
  }

  async function fetchAll(): Promise<TRecord[]> {
    const started = ++revision
    try {
      const raw = dashboard && options.paged
        ? await readEveryPage<TRecord>((page, perPage) =>
          dashboardApi(`${path}?page=${page}&per_page=${perPage}`))
        : await dashboardApi<unknown>(path)
      if (revision !== started)
        return items.value
      const list = unwrapList<TRecord>(raw)
      items.value = list
      return list
    }
    catch (error) {
      if (started === revision)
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
      items.value = [...items.value, created]
      revision++
      notify('created')
      return created
    }
    catch (error) {
      pushToast('error', `Failed to create ${options.singular}`, { detail: String(error) })
      return null
    }
  }

  async function updateById<TPayload = TRecord>(id: number | string, payload: TPayload): Promise<TRecord | null> {
    try {
      if (!validId(id))
        throw new TypeError('Record ID is required')
      const raw = await dashboardApi<unknown>(`${path}/${encodeURIComponent(String(id))}`, {
        method: 'PATCH',
        body: payload,
      })
      const updated = unwrapItem<TRecord>(raw)
      if (String(updated.id) !== String(id))
        throw new TypeError('The server returned a different record')
      const index = items.value.findIndex(item => String(item.id) === String(id))
      const merged = { ...items.value[index], ...updated }
      revision++
      if (index >= 0)
        items.value = items.value.with(index, merged)
      notify('updated')
      return merged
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
      if (!validId(id))
        throw new TypeError('Record ID is required')
      const raw = await dashboardApi<unknown>(`${path}/${encodeURIComponent(String(id))}`, {
        method: 'DELETE',
      })
      checkSuccess(raw)
      items.value = items.value.filter(item => String(item.id) !== String(id))
      revision++
      notify('deleted')
      return true
    }
    catch (error) {
      pushToast('error', `Failed to delete ${options.singular}`, { detail: String(error) })
      return false
    }
  }

  return { items, fetchAll, create, update, updateById, remove }
}

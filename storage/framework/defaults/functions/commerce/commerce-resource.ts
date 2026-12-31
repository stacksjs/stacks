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
    || ('ok' in payload && payload.ok === false)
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

  async function fetchPages(): Promise<TRecord[]> {
    let total: number | undefined
    const rows = await readEveryPage<TRecord>(async (page, perPage) => {
      const result = await dashboardApi<{ records: TRecord[], total?: number }>(`${path}?page=${page}&per_page=${perPage}`)
      checkSuccess(result)
      total = result.total ?? total
      return result
    })
    if (total !== undefined && rows.length < total)
      throw new Error('The server returned an incomplete list')

    return rows
  }

  async function fetchAll(): Promise<TRecord[]> {
    const started = ++revision

    try {
      const raw = dashboard && options.paged
        ? await fetchPages()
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

  function saveRow(row: TRecord, action: 'created' | 'updated'): TRecord {
    const index = items.value.findIndex(item => String(item.id) === String(row.id))
    revision++

    if (index >= 0) {
      // The list can include relationships omitted by a write response.
      row = { ...items.value[index], ...row }
      items.value = items.value.with(index, row)
    }
    else if (action === 'created') {
      items.value = [...items.value, row]
    }

    notify(action)
    return row
  }

  async function create(payload: TCreate): Promise<TRecord | null> {
    try {
      const raw = await dashboardApi<unknown>(path, {
        method: 'POST',
        body: payload,
      })
      return saveRow(unwrapItem<TRecord>(raw), 'created')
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

      return saveRow(updated, 'updated')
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
      revision++
      items.value = items.value.filter(item => String(item.id) !== String(id))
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

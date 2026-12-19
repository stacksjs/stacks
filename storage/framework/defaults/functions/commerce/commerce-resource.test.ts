import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { clearAllToasts, useToasts } from '../toasts'
import { createCommerceResource } from './commerce-resource'
import { createDashboardResource } from './shippings/dashboard-resource'

interface Row {
  id?: number
  name: string
}

const originalFetch = globalThis.fetch
const responses: Array<Response | Promise<Response>> = []
let requests = 0
beforeEach(() => {
  requests = 0
  globalThis.fetch = (async () => {
    requests++
    const response = responses.shift()
    if (!response)
      throw new Error('Unexpected request')
    return response
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
  responses.length = 0
  clearAllToasts()
})

const labels = { singular: 'row', plural: 'rows', storageKey: 'test-commerce-rows' }
const saved = { id: 1, name: 'Original' }

function commerce() {
  return createCommerceResource<Row>({ ...labels, endpoint: '/commerce/rows' })
}

function shipping() {
  const resource = createDashboardResource<Row, Row>({ ...labels, path: '/api/dashboard/commerce/rows' })
  return { ...resource, remove: resource.destroy }
}

for (const make of [commerce, shipping]) {
  describe(make.name, () => {
    it('rejects a failed creation without adding a placeholder row', async () => {
      const resource = make()
      responses.push(Response.json({ success: false, data: null }))
      expect(await resource.create({ name: 'Draft' })).toBeNull()
      expect(resource.items.value).toEqual([])
      expect(useToasts().toasts().at(-1)?.type).toBe('error')
    })

    it('never replaces a different row when the update response has the wrong ID', async () => {
      const resource = make()
      const rows = [saved, { id: 2, name: 'Other' }]
      resource.items.value = rows
      responses.push(Response.json({ id: 2, name: 'Wrong' }))
      expect(await resource.update(saved)).toBeNull()
      expect(resource.items.value).toEqual(rows)
    })

    it('prevents writes without a usable record ID', async () => {
      const resource = make()
      expect(await resource.update({ name: 'Draft' })).toBeNull()
      expect(await resource.remove(Number.NaN)).toBeFalse()
      expect(requests).toBe(0)
    })

    it('keeps the row when a delete is refused in a successful HTTP response', async () => {
      const resource = make()
      resource.items.value = [saved]
      responses.push(Response.json({ success: false, error: 'Still in use' }))
      expect(await resource.remove(1)).toBeFalse()
      expect(resource.items.value).toEqual([saved])
      expect(useToasts().toasts().at(-1)?.type).toBe('error')
    })
  })
}

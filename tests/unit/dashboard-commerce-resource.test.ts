import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { clearAllToasts, useToasts } from '../../storage/framework/defaults/functions/toasts'
import { createCommerceResource } from '../../storage/framework/defaults/functions/commerce/commerce-resource'
import { createDashboardResource } from '../../storage/framework/defaults/functions/commerce/shippings/dashboard-resource'

interface Row {
  id?: number
  name: string
}

const originalFetch = globalThis.fetch
const responses: Array<Response | Promise<Response>> = []
const requests: string[] = []
beforeEach(() => {
  requests.length = 0
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    requests.push(`${init?.method} ${new URL(url, 'https://example.test').pathname}`)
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

it('encodes a dashboard record ID as one path segment on update and removal', async () => {
  const resource = createCommerceResource<{ id: string }>({ ...labels, path: '/api/dashboard/commerce/rows' })
  const row = { id: 'route/A ?#%' }
  responses.push(Response.json(row), Response.json({ success: true }))
  expect(await resource.update(row)).toEqual(row)
  expect(await resource.remove(row.id)).toBeTrue()
  expect(requests).toEqual([
    'PATCH /api/dashboard/commerce/rows/route%2FA%20%3F%23%25',
    'DELETE /api/dashboard/commerce/rows/route%2FA%20%3F%23%25',
  ])
})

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
      expect(requests).toHaveLength(0)
    })

    it('keeps the row when a delete is refused in a successful HTTP response', async () => {
      const resource = make()
      resource.items.value = [saved]
      for (const refusal of [{ success: false, error: 'Still in use' }, { ok: false, message: 'Still in use' }]) {
        responses.push(Response.json(refusal))
        expect(await resource.remove(1)).toBeFalse()
        expect(resource.items.value).toEqual([saved])
        expect(useToasts().toasts().at(-1)?.type).toBe('error')
      }
    })

    it('retains the last list on malformed responses but honors an empty result', async () => {
      const resource = make()
      resource.items.value = [saved]
      responses.push(Response.json({ data: null }), Response.json([null]), Response.json([]))
      expect(await resource.fetchAll()).toEqual([saved])
      expect(await resource.fetchAll()).toEqual([saved])
      expect(resource.items.value).toEqual([saved])
      expect(await resource.fetchAll()).toEqual([])
      expect(resource.items.value).toEqual([])
    })

    it('a slow refresh cannot undo a completed deletion', async () => {
      const resource = make()
      resource.items.value = [saved]
      const slow = Promise.withResolvers<Response>()
      responses.push(slow.promise, new Response(null, { status: 204 }))
      const refresh = resource.fetchAll()
      expect(await resource.remove(1)).toBeTrue()
      slow.resolve(Response.json([saved]))
      expect(await refresh).toEqual([])
      expect(resource.items.value).toEqual([])
    })

    it('an older response cannot overwrite a newer refresh', async () => {
      const resource = make()
      const slow = Promise.withResolvers<Response>()
      responses.push(slow.promise, Response.json([saved]))
      const first = resource.fetchAll()
      expect(await resource.fetchAll()).toEqual([saved])
      slow.resolve(Response.json([]))
      expect(await first).toEqual([saved])
      expect(resource.items.value).toEqual([saved])
    })

    it('reconciles string and numeric IDs on edits and deletes', async () => {
      const resource = make()
      const edited = { id: '1', name: 'Edited' }
      responses.push(Response.json([{ ...saved, id: '1' }]), Response.json(edited), new Response(null, { status: 204 }))
      await resource.fetchAll()
      expect(await resource.update(saved)).toEqual(edited)
      expect(resource.items.value).toEqual([edited])
      expect(await resource.remove(1)).toBeTrue()
      expect(resource.items.value).toEqual([])
    })

    it('retains fields from the list omitted from the patch response', async () => {
      const resource = make()
      responses.push(Response.json([{ ...saved, zones: ['East'] }]), Response.json({ id: 1, name: 'Edited' }))
      await resource.fetchAll()
      const edited = { id: 1, name: 'Edited', zones: ['East'] }
      expect(await resource.update(saved)).toEqual(edited)
      expect(resource.items.value).toEqual([edited])
    })

    it('does not duplicate a new row already visible in a refresh', async () => {
      const resource = make()
      const slow = Promise.withResolvers<Response>()
      responses.push(slow.promise, Response.json([saved]))
      const creation = resource.create({ name: saved.name })
      await resource.fetchAll()
      slow.resolve(Response.json({ data: saved }))
      expect(await creation).toEqual(saved)
      expect(resource.items.value).toEqual([saved])
    })
  })
}

it('does not publish a partial delivery list when a page comes back short', async () => {
  const resource = createDashboardResource<Row, Row>({ ...labels, path: '/api/dashboard/commerce/routes', paged: true })
  resource.items.value = [saved]
  const rows = [{ id: 2, name: 'New route' }]
  responses.push(Response.json({ records: rows, total: 2 }), Response.json({ records: rows, total: 1 }))
  expect(await resource.fetchAll()).toEqual([saved])
  expect(resource.items.value).toEqual([saved])
  expect(await resource.fetchAll()).toEqual(rows)
})

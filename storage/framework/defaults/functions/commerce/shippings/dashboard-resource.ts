import { createCommerceResource } from '../commerce-resource'

interface DashboardResourceRecord {
  id?: number
}

interface DashboardResourceOptions {
  path: string
  storageKey: string
  singular: string
  plural: string
  /**
   * The endpoint answers one page at a time (`{ records, total }`, with
   * `page` and `per_page`) instead of a bare array, as the dashboard's
   * delivery routes do (stacksjs/stacks#3218). `fetchAll` then reads every
   * page, so it still returns every record.
   */
  paged?: boolean
}

export function createDashboardResource<
  TRecord extends DashboardResourceRecord,
  TCreate,
>(options: DashboardResourceOptions) {
  const { items, fetchAll, create, update, remove } = createCommerceResource<TRecord, TCreate>(options)
  return { items, fetchAll, create, update, destroy: (id: number) => remove(id) }
}

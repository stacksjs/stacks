import { getDatabaseRuntime } from '../database'
import { cmsTable, cmsTableRef } from '../tables'

export interface MenuTreeItem {
  id: number
  label: string
  href: string
  target: '_self' | '_blank'
  visibility: 'public' | 'auth'
  children: MenuTreeItem[]
}

interface MenuItemRow {
  id: number
  label: string
  url: string | null
  target: string | null
  parent_id: number | null
  position: number | null
  visibility: string | null
  page_path: string | null
  page_status: string | null
}

/**
 * The nested items of a site's menu by handle (`main`, `footer`, ...).
 * Page-linked items resolve to the page's current path - so a slug change
 * updates navigation for free - and drop out while the page is unpublished.
 */
export async function fetchMenuTree(siteId: number, handle: string): Promise<MenuTreeItem[]> {
  const { db, asRows } = await getDatabaseRuntime()

  const menu = await db
    .selectFrom(cmsTableRef('menus'))
    .where('site_id', '=', siteId)
    .where('handle', '=', handle)
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined

  if (!menu)
    return []

  const menuItemsTable = cmsTable('menu_items')
  const pagesTable = cmsTable('pages')
  const rows = asRows<MenuItemRow>(await db
    .selectFrom(cmsTableRef('menu_items'))
    .leftJoin(pagesTable, `${pagesTable}.id`, '=', `${menuItemsTable}.page_id`)
    .where(`${menuItemsTable}.menu_id`, '=', menu.id)
    .select([
      `${menuItemsTable}.id as id`,
      `${menuItemsTable}.label as label`,
      `${menuItemsTable}.url as url`,
      `${menuItemsTable}.target as target`,
      `${menuItemsTable}.parent_id as parent_id`,
      `${menuItemsTable}.position as position`,
      `${menuItemsTable}.visibility as visibility`,
      `${pagesTable}.path as page_path`,
      `${pagesTable}.status as page_status`,
    ])
    .orderBy(`${menuItemsTable}.position`, 'asc')
    .execute())

  const toItem = (row: MenuItemRow): MenuTreeItem | null => {
    const href = row.url ?? (row.page_status === 'published' ? row.page_path : null)
    if (!href)
      return null

    return {
      id: row.id,
      label: row.label,
      href,
      target: row.target === '_blank' ? '_blank' : '_self',
      visibility: row.visibility === 'auth' ? 'auth' : 'public',
      children: [],
    }
  }

  const byId = new Map<number, MenuTreeItem>()
  const roots: MenuTreeItem[] = []

  const parentById = new Map<number, number | null>()

  for (const row of rows) {
    const item = toItem(row)

    if (item) {
      byId.set(row.id, item)
      parentById.set(row.id, row.parent_id ?? null)
    }
  }

  const wouldCycle = (itemId: number, parentId: number): boolean => {
    let cursor: number | null | undefined = parentId
    const seen = new Set<number>([itemId])

    while (cursor != null) {
      if (seen.has(cursor))
        return true

      seen.add(cursor)
      cursor = parentById.get(cursor)
    }

    return false
  }

  for (const row of rows) {
    const item = byId.get(row.id)
    if (!item)
      continue

    const parentId = row.parent_id
    const parent = parentId && !wouldCycle(row.id, parentId) ? byId.get(parentId) : undefined

    if (parent) {
      parent.children.push(item)
    }
    else {
      parentById.set(row.id, null)
      roots.push(item)
    }
  }

  return roots
}

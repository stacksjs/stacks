/**
 * One page of a `selectAll()`, oldest row first, or every row when no `limit`
 * is given. Ordered, because pages of an unordered query can repeat and miss
 * rows. Lists used to be read whole and cut to a page afterwards.
 */
export function pageOfRows<Query>(query: Query, limit?: number, offset?: number): Query {
  let page = (query as any).orderBy('id', 'asc')
  if (limit !== undefined && limit > 0)
    page = page.limit(limit)
  if (offset !== undefined && offset > 0)
    page = page.offset(offset)
  return page as Query
}

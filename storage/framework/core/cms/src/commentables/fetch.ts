import { getDatabaseRuntime, getDb } from '../database'
import { formatDate, sqlDateTime } from '../dates'
import type { CommentStatus } from './statuses'
import { cmsTable, cmsTableRef } from '../tables'

export interface Commentable {
  id?: number
  title: string
  body: string
  status: string
  approved_at: number | null
  rejected_at: number | null
  commentables_id: number
  commentables_type: string
  reports_count?: number
  reported_at?: number | null
  upvotes_count?: number
  downvotes_count?: number
  user_id: number | null
  created_at?: string
  updated_at?: string | null
}

export type { CommentStatus } from './statuses'

export async function fetchComments(options: {
  status?: Commentable['status']
  commentables_id?: number
  commentables_type?: string
  limit?: number
  offset?: number
} = {}): Promise<Commentable[]> {
  const db = await getDb()
  let query = db.selectFrom(cmsTableRef('commentables'))

  if (options.status)
    query = query.where('status', '=', options.status)

  if (options.commentables_id)
    query = query.where('commentables_id', '=', options.commentables_id)

  if (options.commentables_type)
    query = query.where('commentables_type', '=', options.commentables_type)

  if (options.limit)
    query = query.limit(options.limit)

  if (options.offset)
    query = query.offset(options.offset)

  return query.selectAll().execute() as unknown as Promise<Commentable[]>
}

export async function fetchCommentById(id: number): Promise<Commentable | undefined> {
  const db = await getDb()
  return db
    .selectFrom(cmsTableRef('commentables'))
    .where('id', '=', id)
    .selectAll()
    .executeTakeFirst() as unknown as Promise<Commentable | undefined>
}

export async function fetchCommentsByCommentables(
  commentables_id: number,
  commentables_type: string,
  options: { status?: Commentable['status'], limit?: number, offset?: number } = {},
): Promise<Commentable[]> {
  const db = await getDb()
  let query = db
    .selectFrom(cmsTableRef('commentables'))
    .where('commentables_id', '=', commentables_id)
    .where('commentables_type', '=', commentables_type)

  if (options.status)
    query = query.where('status', '=', options.status)

  if (options.limit)
    query = query.limit(options.limit)

  if (options.offset)
    query = query.offset(options.offset)

  return query.selectAll().execute() as unknown as Promise<Commentable[]>
}

/**
 * Fetch comment counts for different time periods
 *
 * @param days The number of days to look back (e.g., 7, 14, 30, 60, 90)
 * @returns The count of comments within the specified time period
 */
export async function fetchCommentCountByPeriod(days: number): Promise<number> {
  const db = await getDb()
  try {
    const result = await db
      .selectFrom(cmsTableRef('commentables'))
      .where('created_at', '>=', sqlDateTime(new Date(Date.now() - days * 24 * 60 * 60 * 1000)))
      .count()

    return Number(result) || 0
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to fetch comment count: ${error.message}`)
    }

    throw error
  }
}

export async function fetchCommentsByStatus(status: CommentStatus, options: { limit?: number, offset?: number } = {}): Promise<Commentable[]> {
  const db = await getDb()
  try {
    let query = db
      .selectFrom(cmsTableRef('commentables'))
      .where('status', '=', status)

    if (options.limit)
      query = query.limit(options.limit)

    if (options.offset)
      query = query.offset(options.offset)

    return query.selectAll().execute() as unknown as Promise<Commentable[]>
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to fetch comments by status: ${error.message}`)
    }

    throw error
  }
}

export async function calculateApprovalRate(): Promise<{ approved: number, total: number, rate: number }> {
  const db = await getDb()
  try {
    const [approvedCount, totalCount] = await Promise.all([
      db
        .selectFrom(cmsTableRef('commentables'))
        .where('status', '=', 'approved')
        .count(),
      db
        .selectFrom(cmsTableRef('commentables'))
        .count(),
    ])

    const approved = Number(approvedCount || 0)
    const total = Number(totalCount || 0)
    const rate = total > 0 ? (approved / total) * 100 : 0

    return {
      approved,
      total,
      rate,
    }
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to calculate approval rate: ${error.message}`)
    }

    throw error
  }
}

export interface PostWithCommentCount {
  id: number
  title: string
  comment_count: number
}

export interface DateRange {
  startDate: Date
  endDate: Date
}

export async function fetchPostsWithMostComments(dateRange: DateRange, options: { limit?: number } = {}): Promise<PostWithCommentCount[]> {
  const { db, sql } = await getDatabaseRuntime()
  try {
    const postsTable = cmsTable('posts')
    const commentablesTable = cmsTable('commentables')
    // The count was never selected, so every comment_count read 0, and the
    // list was ordered by post id rather than by how many comments it had.
    let query = db
      .selectFrom(cmsTableRef('posts'))
      .leftJoin(commentablesTable, `${postsTable}.id`, '=', `${commentablesTable}.commentables_id`)
      .where(`${commentablesTable}.created_at`, '>=', formatDate(dateRange.startDate))
      .where(`${commentablesTable}.created_at`, '<=', formatDate(dateRange.endDate))
      .select([
        `${postsTable}.id`,
        `${postsTable}.title`,
        sql`count(${sql.ref(`${commentablesTable}.id`)})`.as('comment_count'),
      ])
      .groupBy(`${postsTable}.id`, `${postsTable}.title`)
      .orderBy('comment_count', 'desc')

    if (options.limit)
      query = query.limit(options.limit)

    const results = await query.execute()

    return (results as Record<string, unknown>[]).map((row: Record<string, unknown>) => ({
      id: Number(row.id),
      title: String(row.title),
      comment_count: Number(row.comment_count || 0),
    }))
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to fetch posts with most comments: ${error.message}`)
    }

    throw error
  }
}

export interface BarGraphData {
  labels: string[]
  values: number[]
}

export async function fetchCommentCountBarGraph(dateRange: DateRange, options: { limit?: number } = {}): Promise<BarGraphData> {
  try {
    const posts = await fetchPostsWithMostComments(dateRange, options)

    return {
      labels: posts.map((post: any) => post.title),
      values: posts.map((post: any) => post.comment_count),
    }
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to fetch bar graph data: ${error.message}`)
    }

    throw error
  }
}

export interface DonutGraphData {
  labels: string[]
  values: number[]
  percentages: number[]
}

export async function fetchStatusDistributionDonut(dateRange: DateRange): Promise<DonutGraphData> {
  const { db, sql } = await getDatabaseRuntime()
  try {
    // Each status's count has to be selected: without it every value was 0.
    const results = await db
      .selectFrom(cmsTableRef('commentables'))
      .where('created_at', '>=', formatDate(dateRange.startDate))
      .where('created_at', '<=', formatDate(dateRange.endDate))
      .select([
        'status',
        sql`count(*)`.as('count'),
      ])
      .groupBy('status')
      .execute()

    const typedResults = results as Record<string, unknown>[]
    const total = typedResults.reduce((sum: number, row: Record<string, unknown>) => sum + Number(row.count || 0), 0)
    const labels = typedResults.map((row: Record<string, unknown>) => String(row.status))
    const values = typedResults.map((row: Record<string, unknown>) => Number(row.count || 0))
    const percentages = values.map((value: number) => total > 0 ? (value / total) * 100 : 0)

    return {
      labels,
      values,
      percentages,
    }
  }
  catch (error) {
    if (error instanceof Error)
      throw new TypeError(`Failed to fetch status distribution: ${error.message}`)

    throw error
  }
}

export interface LineGraphData {
  labels: string[]
  values: number[]
}

export async function fetchMonthlyCommentCounts(dateRange: DateRange): Promise<LineGraphData> {
  const { db, sql } = await getDatabaseRuntime()
  try {
    // Each timestamp's count has to be selected: without it every month was 0.
    const results = await db
      .selectFrom(cmsTableRef('commentables'))
      .where('created_at', '>=', formatDate(dateRange.startDate))
      .where('created_at', '<=', formatDate(dateRange.endDate))
      .select([
        'created_at',
        sql`count(*)`.as('count'),
      ])
      .groupBy('created_at')
      .orderBy('created_at', 'asc')
      .execute()

    // Group results by year and month
    const monthlyCounts = new Map<string, number>()
    ;(results as Record<string, unknown>[]).forEach((row: Record<string, unknown>) => {
      if (!row.created_at)
        return
      const date = new Date(row.created_at as string)
      const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`
      monthlyCounts.set(key, (monthlyCounts.get(key) || 0) + Number(row.count || 0))
    })

    // Convert to arrays for the graph
    const labels: string[] = []
    const values: number[] = []
    monthlyCounts.forEach((count: any, key: any) => {
      const [year, month] = key.split('-')
      labels.push(new Date(Number(year), Number(month) - 1).toLocaleString('default', { month: 'short', year: 'numeric' }))
      values.push(count)
    })

    return { labels, values }
  }
  catch (error) {
    if (error instanceof Error)
      throw new TypeError(`Failed to fetch monthly comment counts: ${error.message}`)

    throw error
  }
}

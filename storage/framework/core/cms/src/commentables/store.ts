import type { CommentablesTable } from '@stacksjs/orm'
import { getDb } from '../database'
import { sqlDateTime } from '../dates'
import { resolveWrittenRow } from '../results'
import { cmsTable, cmsTableRef } from '../tables'

// SQLite returns only { changes, lastInsertRowid } from an insert/update, not
// the row, so `.returningAll()` cannot be trusted across drivers. After a write
// we re-read the row by its id: for a create, resolveWrittenRow derives the id
// from the write result; for an update we already hold it.
async function readComment(db: any, id: number): Promise<CommentablesTable> {
  const row = await db.selectFrom(cmsTableRef('commentables')).where('id', '=', id).selectAll().executeTakeFirst()

  if (!row)
    throw new Error(`Comment ${id} not found after write`)

  return row as CommentablesTable
}

export interface BeforeCommentContext {
  title: string
  body: string
  commentables_id: number
  commentables_type: string
  parent_id: number | null
  user_id?: number | null
  status?: string
}

export type BeforeCommentDecision =
  | { allowed: true, status?: 'pending' | 'approved' | 'rejected' | 'spam', reason?: undefined }
  | { allowed: false, reason?: string, status?: undefined }

export type BeforeCommentHook = (
  context: BeforeCommentContext,
) => Promise<boolean | BeforeCommentDecision | void> | boolean | BeforeCommentDecision | void

export interface CommentHookOptions {
  /** Optional spam/rate-limit guard executed before persisting a comment. */
  onBeforeComment?: BeforeCommentHook
}

let registeredBeforeCommentHook: BeforeCommentHook | null = null

/**
 * Register (or clear with `null`) a global pre-comment spam/rate-limit hook.
 */
export function onBeforeComment(hook: BeforeCommentHook | null): void {
  registeredBeforeCommentHook = hook
}

async function runBeforeCommentHook(
  context: BeforeCommentContext,
  overrideHook?: BeforeCommentHook,
): Promise<{ statusOverride?: string }> {
  const hook = overrideHook ?? registeredBeforeCommentHook
  if (!hook)
    return {}

  const decision = await hook(context)
  if (decision === false)
    throw new Error('Comment rejected by spam/rate-limit check')

  if (decision && typeof decision === 'object') {
    if (decision.allowed === false)
      throw new Error(decision.reason || 'Comment rejected by spam/rate-limit check')
    if (decision.status)
      return { statusOverride: decision.status }
  }

  return {}
}

function resolveParentId(data: { parentId?: number | null, parent_id?: number | null }): number | null {
  const raw = data.parentId !== undefined ? data.parentId : data.parent_id
  if (raw === undefined || raw === null)
    return null
  if (!Number.isSafeInteger(raw) || raw <= 0)
    throw new RangeError(`Invalid parent_id: ${String(raw)}`)
  return raw
}

export interface CreateCommentInput {
  title: string
  body: string
  commentables_id: number
  commentables_type: string
  /** Optional parent comment id for threaded replies. */
  parentId?: number | null
  /** Snake-case alias for `parentId`. */
  parent_id?: number | null
  user_id?: number | null
  status?: string
}

export interface UpdateCommentInput {
  title?: string
  body?: string
  status?: string
}

export const VALID_COMMENT_STATUSES = ['pending', 'approved', 'rejected', 'spam'] as const
export type CommentStatus = (typeof VALID_COMMENT_STATUSES)[number]

function assertValidCommentStatus(status: unknown): CommentStatus {
  if (typeof status !== 'string' || !(VALID_COMMENT_STATUSES as readonly string[]).includes(status))
    throw new Error(`Invalid comment status: ${String(status)}. Allowed: ${VALID_COMMENT_STATUSES.join(', ')}`)
  return status as CommentStatus
}

async function assertParentBelongsToTarget(
  db: any,
  parentId: number,
  commentablesId: number,
  commentablesType: string,
): Promise<void> {
  const parent = await db
    .selectFrom(cmsTableRef('commentables'))
    .where('id', '=', parentId)
    .select(['id', 'commentables_id', 'commentables_type'])
    .executeTakeFirst() as { id: number, commentables_id: number, commentables_type: string } | undefined

  if (!parent)
    throw new Error(`Parent comment ${parentId} not found`)

  if (Number(parent.commentables_id) !== Number(commentablesId) || String(parent.commentables_type) !== String(commentablesType))
    throw new Error(`Parent comment ${parentId} does not belong to (${commentablesId}, ${commentablesType})`)
}

export async function createComment(
  data: CreateCommentInput,
  options: CommentHookOptions = {},
): Promise<CommentablesTable> {
  const db = await getDb()
  const now = new Date()
  const parentId = resolveParentId(data)

  if (data.status !== undefined)
    assertValidCommentStatus(data.status)

  if (parentId !== null)
    await assertParentBelongsToTarget(db, parentId, data.commentables_id, data.commentables_type)

  const hookResult = await runBeforeCommentHook({
    title: data.title,
    body: data.body,
    commentables_id: data.commentables_id,
    commentables_type: data.commentables_type,
    parent_id: parentId,
    user_id: data.user_id ?? null,
    status: data.status ?? 'pending',
  }, options.onBeforeComment)

  const finalStatus = assertValidCommentStatus(hookResult.statusOverride ?? data.status ?? 'pending')

  const commentData: Record<string, unknown> = {
    title: data.title,
    body: data.body,
    commentables_id: data.commentables_id,
    commentables_type: data.commentables_type,
    status: finalStatus,
    created_at: sqlDateTime(now),
    ...(parentId !== null && { parent_id: parentId }),
    ...(data.user_id !== undefined && data.user_id !== null && { user_id: data.user_id }),
  }

  const written = await db
    .insertInto(cmsTableRef('commentables'))
    .values(commentData)
    .returningAll()
    .executeTakeFirst()

  const comment = await resolveWrittenRow<CommentablesTable>(db, cmsTable('commentables'), written)

  if (!comment)
    throw new Error('Failed to create comment')

  return comment
}

export async function updateComment(
  id: number,
  input: UpdateCommentInput,
): Promise<CommentablesTable> {
  const db = await getDb()
  // Allowlist mutable fields strictly so callers cannot overwrite ownership,
  // target entity bindings, or moderation timestamps via extra properties.
  const updates: Record<string, unknown> = {
    updated_at: sqlDateTime(),
  }
  if (input.title !== undefined)
    updates.title = input.title
  if (input.body !== undefined)
    updates.body = input.body
  if (input.status !== undefined)
    updates.status = assertValidCommentStatus(input.status)

  await db
    .updateTable(cmsTableRef('commentables'))
    .set(updates)
    .where('id', '=', id)
    .execute()

  return readComment(db, id)
}

export async function approveComment(id: number): Promise<CommentablesTable> {
  const db = await getDb()
  const now = sqlDateTime()
  await db
    .updateTable(cmsTableRef('commentables'))
    .set({
      status: 'approved',
      approved_at: now as unknown as number,
      updated_at: now,
    })
    .where('id', '=', id)
    .execute()

  return readComment(db, id)
}

export async function rejectComment(id: number): Promise<CommentablesTable> {
  const db = await getDb()
  const now = sqlDateTime()
  await db
    .updateTable(cmsTableRef('commentables'))
    .set({
      status: 'rejected',
      rejected_at: now as unknown as number,
      updated_at: now,
    })
    .where('id', '=', id)
    .execute()

  return readComment(db, id)
}

export async function deleteComment(id: number): Promise<void> {
  const db = await getDb()
  await db
    .deleteFrom(cmsTableRef('commentables'))
    .where('id', '=', id)
    .execute()
}

export interface CommentStore {
  title: string
  body: string
  status?: string
  user_id: number
  commentables_id: number
  commentables_type: string
  parentId?: number | null
  parent_id?: number | null
  is_active?: boolean | null
  approved_at?: string | number | null
  rejected_at?: string | number | null
}

/**
 * Create a new comment
 *
 * @param data The comment data to store
 * @param options Optional hooks (e.g. `onBeforeComment`)
 * @returns The newly created comment record
 */
export async function store(
  data: CommentStore,
  options: CommentHookOptions = {},
): Promise<CommentablesTable> {
  const db = await getDb()
  try {
    if (!data.title || data.title.trim() === '') {
      throw new Error('Comment title is required')
    }

    if (!data.body || data.body.trim() === '') {
      throw new Error('Comment body is required')
    }

    if (!data.commentables_type || data.commentables_type.trim() === '') {
      throw new Error('Comment commentables_type is required')
    }

    if (data.status !== undefined) {
      assertValidCommentStatus(data.status)
    }

    const parentId = resolveParentId(data)
    if (parentId !== null) {
      await assertParentBelongsToTarget(db, parentId, data.commentables_id, data.commentables_type)
    }

    const hookResult = await runBeforeCommentHook({
      title: data.title,
      body: data.body,
      commentables_id: data.commentables_id,
      commentables_type: data.commentables_type,
      parent_id: parentId,
      user_id: data.user_id,
      status: data.status,
    }, options.onBeforeComment)

    const resolvedStatus = hookResult.statusOverride !== undefined
      ? assertValidCommentStatus(hookResult.statusOverride)
      : data.status

    // An absent status or is_active is left out so the column defaults
    // ('pending', true) apply. Written as undefined it binds NULL, which
    // both NOT NULL columns reject (stacksjs/stacks#3010).
    const commentData: Record<string, unknown> = {
      title: data.title,
      body: data.body,
      commentables_id: data.commentables_id,
      commentables_type: data.commentables_type,
      user_id: data.user_id,
      ...(parentId !== null && { parent_id: parentId }),
      ...(resolvedStatus !== undefined && { status: resolvedStatus }),
      ...(data.is_active !== undefined && { is_active: data.is_active }),
    }

    const written = await db
      .insertInto(cmsTableRef('commentables'))
      .values(commentData)
      .returningAll()
      .executeTakeFirst()

    const result = await resolveWrittenRow<CommentablesTable>(db, cmsTable('commentables'), written)

    if (!result) {
      throw new Error('Failed to create comment')
    }

    return result
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to store comment: ${error.message}`)
    }

    throw error
  }
}

export interface CommentTreeInput {
  id: number
  parent_id?: number | null
  parentId?: number | null
}

export type CommentTreeNode<T extends CommentTreeInput> = T & {
  replies: CommentTreeNode<T>[]
}

/**
 * Assemble a flat list of comments into a nested reply tree.
 * Handles out-of-order inputs, promotes orphaned replies (whose parent is
 * missing from the list) to top-level roots, and guards against cycles.
 */
export function buildCommentTree<T extends CommentTreeInput>(comments: ReadonlyArray<T>): CommentTreeNode<T>[] {
  const nodes = new Map<number, CommentTreeNode<T>>()
  const parentOf = new Map<number, number | null>()

  for (const comment of comments) {
    const id = Number(comment.id)
    const rawParent = comment.parent_id !== undefined ? comment.parent_id : comment.parentId
    const parentId = rawParent !== undefined && rawParent !== null ? Number(rawParent) : null
    nodes.set(id, { ...comment, replies: [] })
    parentOf.set(id, parentId)
  }

  // Detect whether attaching `childId` under `parentId` would form a cycle.
  const createsCycle = (childId: number, parentId: number): boolean => {
    let cursor: number | null | undefined = parentId
    const seen = new Set<number>([childId])
    while (cursor !== null && cursor !== undefined) {
      if (seen.has(cursor))
        return true
      seen.add(cursor)
      cursor = parentOf.get(cursor)
    }
    return false
  }

  const roots: CommentTreeNode<T>[] = []
  for (const comment of comments) {
    const id = Number(comment.id)
    const node = nodes.get(id)!
    const parentId = parentOf.get(id) ?? null

    if (parentId !== null && parentId !== id && nodes.has(parentId) && !createsCycle(id, parentId)) {
      nodes.get(parentId)!.replies.push(node)
    }
    else {
      roots.push(node)
    }
  }

  return roots
}

/** Every status a comment can be stored with. */
export const VALID_COMMENT_STATUSES = ['pending', 'approved', 'rejected', 'spam'] as const
export type CommentStatus = (typeof VALID_COMMENT_STATUSES)[number]

export function assertValidCommentStatus(status: unknown): CommentStatus {
  if (typeof status !== 'string' || !(VALID_COMMENT_STATUSES as readonly string[]).includes(status))
    throw new Error(`Invalid comment status: ${String(status)}. Allowed: ${VALID_COMMENT_STATUSES.join(', ')}`)

  return status as CommentStatus
}

/**
 * The dates that go with a status, in the epoch milliseconds their `BIGINT`
 * columns hold. Both are always set, so an approved comment that is later
 * rejected does not keep the date it was approved.
 */
export function moderationDates(status: CommentStatus): { approved_at: number | null, rejected_at: number | null } {
  const now = Date.now()
  return {
    approved_at: status === 'approved' ? now : null,
    rejected_at: status === 'rejected' || status === 'spam' ? now : null,
  }
}

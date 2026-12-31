import { authors } from '@stacksjs/cms'

/**
 * Whether `user` wrote the post.
 *
 * `posts.author_id` points at `authors`, whose `user_id` is the account. It was
 * compared to the user's own id, so the user whose id happened to equal an
 * author's could edit and delete that author's posts, and the author could not.
 * An author recorded without an account is matched by email, as storing a post
 * matches one.
 */
export async function wrotePost(post: unknown, user: { id?: unknown, email?: unknown }): Promise<boolean> {
  const { author_id: authorId, user_id: ownerId } = post as { author_id?: unknown, user_id?: unknown }
  // An app whose posts name their user directly.
  if (ownerId !== undefined && ownerId !== null)
    return Number(ownerId) === Number(user.id)
  if (authorId === undefined || authorId === null)
    return false

  const author = await authors.fetchById(Number(authorId)) as { user_id?: unknown, email?: unknown } | undefined
  if (!author)
    return false
  if (author.user_id !== undefined && author.user_id !== null)
    return Number(author.user_id) === Number(user.id)

  return typeof author.email === 'string' && author.email !== '' && author.email === user.email
}

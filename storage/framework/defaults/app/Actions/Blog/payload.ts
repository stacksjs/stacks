import type { BlogPostInput } from '@stacksjs/actions'
import type { RequestInstance } from '@stacksjs/types'
import { BlogAdminError, getBlogPost } from '@stacksjs/actions'
import { parseBooleanInput, parseObjectInput, parseTextInput } from '@stacksjs/validation/input'

/**
 * saveBlogPost replaces the whole file. A PATCH supplies only the body keys
 * being changed. In particular request.get('slug') would read the old route
 * parameter and hide a rename, and an omitted draft must stay a draft.
 */
export function blogPayload(request: RequestInstance, originalSlug = ''): BlogPostInput {
  const current = originalSlug ? getBlogPost(originalSlug) : null
  if (originalSlug && !current)
    throw new BlogAdminError(`No post found with the slug "${originalSlug}".`, 404)

  const data = parseObjectInput(request.jsonBody ?? request.formBody ?? {}, 'Post')
  const input: BlogPostInput = { title: '', originalSlug }

  for (const field of ['slug', 'title', 'description', 'date', 'author', 'authorBio', 'poster'] as const) {
    input[field] = Object.hasOwn(data, field) ? parseTextInput(data[field], field) ?? '' : current?.[field] ?? ''
  }

  for (const field of ['draft', 'featured'] as const) {
    input[field] = parseBooleanInput(data[field], field) ?? current?.[field] ?? false
  }

  // saveBlogPost validates dates and normalizes blank lines without losing Markdown indentation.
  if (Object.hasOwn(data, 'body'))
    input.body = typeof data.body === 'string' ? data.body : parseTextInput(data.body, 'body') ?? ''

  return input
}

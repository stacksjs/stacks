import type { RequestInstance } from '@stacksjs/types'
import { InputValidationError, parseBooleanInput } from '@stacksjs/validation/input'
import { str } from './content-input'

export interface PageInput {
  title: string
  template: string
}

export function parsePublished(value: unknown): boolean {
  return parseBooleanInput(value, 'Published') ?? false
}

const SAFE_PAGE_TEMPLATE_PATTERN = /^[a-z0-9][a-z0-9_-]{2,63}$/i

// eslint-disable-next-line
export function parsePageInput(inputRequest: RequestInstance): { data: PageInput } | { message: string } {
  try {
    parsePublished(inputRequest.get('published'))
  }
  catch (error) {
    if (error instanceof InputValidationError)
      return { message: error.message }

    throw error
  }

  const data = {
    title: str(inputRequest.get('title')).trim(),
    template: str(inputRequest.get('template')).trim() || 'default',
  }

  if (data.title.length < 3 || data.title.length > 255)
    return { message: 'Title must be between 3 and 255 characters.' }

  if (data.template.length < 3)
    return { message: 'Template must have at least 3 characters.' }

  if (!SAFE_PAGE_TEMPLATE_PATTERN.test(data.template))
    return { message: 'Template may only contain letters, numbers, hyphens, and underscores (3-64 characters).' }

  return { data }
}

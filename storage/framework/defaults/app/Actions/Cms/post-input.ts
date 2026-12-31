import type { RequestInstance } from '@stacksjs/types'
import { InputValidationError, parseBooleanInput, parseEnumInput, parseTextInput } from '@stacksjs/validation/input'

/** Validate before creating an author or recording a revision for an invalid edit. */
export function postInput(request: RequestInstance, creating: boolean) {
  try {
    const title = request.get('title')
    if (creating || title !== undefined)
      parseTextInput(title, 'Title', true, 255)

    const value = request.get('status')
    const status = value === undefined ? undefined : parseEnumInput(value, 'Status', ['published', 'draft', 'archived'])
    const featured = parseBooleanInput(request.get('is_featured'), 'Featured')
    return {
      ...(status === undefined ? {} : { status }),
      ...(featured === undefined ? {} : { is_featured: featured }),
    }
  }
  catch (error) {
    if (error instanceof InputValidationError)
      return { error: error.message }

    throw error
  }
}

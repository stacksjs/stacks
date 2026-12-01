import { expect, test } from 'bun:test'
import registry from '../../config/stacks'

/**
 * `buddy new` copies this repository's config/stacks.ts into every app. It
 * registered a placeholder extension, `my-stack`, at stacksjs.com and
 * github.com/stacksjs/my-stack, which a new app then carried as one of its own
 * (stacksjs/stacks#3381). An app starts with no stack extensions; the file's
 * doc comment shows how to add one.
 */
test('a new app starts with no stack extensions', () => {
  expect(registry).toEqual([])
})

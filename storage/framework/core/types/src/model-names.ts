import type { ModelRegistry } from './index'

/**
 * A model name, as narrow as the application has made it.
 *
 * Falls back to `string` while the registry is empty. A project whose barrel
 * has not been generated yet has no list to check against, and rejecting every
 * model name until `buddy generate` runs would be worse than checking none.
 */
export type ModelNames = keyof ModelRegistry extends never
  ? string
  : keyof ModelRegistry & string

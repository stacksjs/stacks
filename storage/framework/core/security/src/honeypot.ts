/**
 * The client half of the `honeypot` middleware.
 *
 * Exported from `@stacksjs/security` so external apps and CI/deploy builds can
 * import `createHoneypot` by package name without inlining it.
 */
export interface HoneypotFields {
  /** The hidden input's value. Empty for a person. */
  _hp: string
  /** Milliseconds between creating the honeypot and reading these fields. */
  _renderedMs: number
}

export interface HoneypotTrap {
  /** Record the hidden input's value. */
  set: (value: unknown) => void
  /** The two fields to send with the submission. */
  fields: () => HoneypotFields
}

export function createHoneypot(now: () => number = Date.now): HoneypotTrap {
  const openedAt = now()
  let value = ''
  return {
    set(next) {
      value = typeof next === 'string' ? next : ''
    },
    fields() {
      return { _hp: value, _renderedMs: Math.max(0, now() - openedAt) }
    },
  }
}

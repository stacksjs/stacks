/**
 * Field names the logger redacts wherever they appear (stacksjs/stacks#3612).
 *
 * `defineModel()` registers every attribute a model declares
 * `encrypted: true`: an app that encrypts a value at rest has said it must not
 * be read in plaintext, and a log line is plaintext. Unlike a key in
 * `config/logging.ts`, which matches any key that contains it, a field matches
 * its whole name only, in any spelling: `medicalNotes`, `medical_notes` and
 * `MEDICAL-NOTES` are one field, while `notes` and `medical_notes_count` are
 * others.
 *
 * Kept on `globalThis`, so the logger sees a field whichever copy of this
 * package registered it (the ORM reaches it through
 * `@stacksjs/logging/runtime`), and registering one never loads the logger.
 */

const FIELDS_KEY = Symbol.for('@stacksjs/logging:scrub-fields')

/** A name without case or separators: the form all its spellings share. */
export function compactFieldName(name: string): string {
  return name.replace(/[\s_-]+/g, '').toLowerCase()
}

/** The registered fields: each compact name, with the name it was registered as. */
function registered(): Map<string, string> {
  const scope = globalThis as Record<symbol, unknown>
  const existing = scope[FIELDS_KEY]
  if (existing instanceof Map)
    return existing as Map<string, string>

  const fields = new Map<string, string>()
  scope[FIELDS_KEY] = fields
  return fields
}

/** Redact these fields wherever a log line, a transport record or an error report carries them. */
export function addScrubFields(...names: string[]): void {
  const fields = registered()

  for (const name of names) {
    if (typeof name !== 'string')
      continue

    const compact = compactFieldName(name)
    if (compact && !fields.has(compact))
      fields.set(compact, name)
  }
}

/** Whether `key` names a registered field, in any spelling. */
export function isScrubField(key: string): boolean {
  const fields = registered()
  return fields.size > 0 && fields.has(compactFieldName(key))
}

/** The registered fields, as they were first registered. */
export function getScrubFields(): string[] {
  return [...registered().values()]
}

/** Forget every registered field. For tests. */
export function clearScrubFields(): void {
  registered().clear()
}

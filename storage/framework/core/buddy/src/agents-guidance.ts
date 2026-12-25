import { createHash } from 'node:crypto'

/**
 * Tells an `AGENTS.md` nobody edited from one a team made its own.
 *
 * `buddy setup:ai` seeds the file once and never overwrites it, and `buddy new`
 * used to copy the framework's own. So an app kept the guidance of the day it
 * was created: 38 of 67 apps on one machine still carried an unedited copy,
 * 27 KB on average, telling every agent session about renamed skills and
 * removed APIs. Refreshing one of those loses nothing, and refreshing an edited
 * one loses the team's work, so the test has to be exact.
 *
 * `defaults/ai/agents-md-history.txt` holds a fingerprint of every version the
 * framework has shipped. A file that matches one is ours to replace.
 */

/** The framework repository's own publishing rule, which `buddy new` replaces. */
export const FRAMEWORK_PUBLISH_RULE: RegExp = /^- Publish completed work to [\s\S]*?(?=\n\n|\n- |\n#)/m
export const APP_PUBLISH_RULE = '- Only commit or push when asked.'

export const AGENTS_HISTORY_FILE = 'defaults/ai/agents-md-history.txt'

/** Codex reads this much of `AGENTS.md` and drops the rest without a word. */
export const AGENTS_BYTE_LIMIT: number = 32 * 1024

/**
 * One version, whatever `buddy new` and the counts did to it: numbers are
 * masked (they are measured, not authored), and either publishing rule,
 * trailing spaces and blank lines are ignored. Any other difference, a deleted
 * line included, gives another fingerprint.
 */
export function agentsFingerprint(text: string): string {
  const lines = text
    .replaceAll('\r\n', '\n')
    .replace(FRAMEWORK_PUBLISH_RULE, '')
    .split('\n')
    .map(line => line.trimEnd().replace(/\d+/g, '#'))
    .filter(line => line && line !== APP_PUBLISH_RULE)

  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 16)
}

/** The fingerprints a history file lists; blank lines and `#` comments are skipped. */
export function parseAgentsHistory(history: string): Set<string> {
  return new Set(history.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#')))
}

/** Whether `text` is, word for word, guidance the framework shipped. */
export function isShippedAgentsGuidance(text: string, history: string): boolean {
  return parseAgentsHistory(history).has(agentsFingerprint(text))
}

/** `history` with the fingerprints of `versions` it lacks appended, or null when it has them all. */
export function extendAgentsHistory(history: string, versions: string[]): string | null {
  const known = parseAgentsHistory(history)
  const missing = [...new Set(versions.map(agentsFingerprint))].filter(entry => !known.has(entry))
  if (missing.length === 0)
    return null

  return `${history.trimEnd()}\n${missing.join('\n')}\n`
}

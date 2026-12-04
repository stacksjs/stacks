/**
 * The spam signals a public form can check without a CAPTCHA.
 *
 * - The honeypot: a field people never see (hidden with CSS, `tabindex=-1`,
 *   `autocomplete=off`). Form-filling bots fill every input, so any value
 *   in it means a bot.
 * - The time on the page: the client reports how many milliseconds passed
 *   between showing the form and sending it. Nobody reads a form and types
 *   their name and email in under a few seconds.
 *
 * - A link in a name: signup spam puts a URL in the name field and a
 *   victim's address in the email field, so the app's own welcome email
 *   carries the link. No one's name contains `https://`, `www.`, a
 *   domain followed by a path, or a link shortener.
 * - Missing fields, on a route that asks for them: a form that renders the
 *   honeypot always sends both fields, so a submission without them did not
 *   come from the page; it was posted straight at the endpoint.
 *
 * None of them proves a human, and neither tracks anyone or loads a third-party
 * script. They stop the common drive-by bots; a rate limit per address or
 * IP is still the caller's job.
 */

export interface SpamSignals {
  /** The hidden honeypot field's value, if the form had one. */
  honeypot?: unknown
  /** Milliseconds the form was open before it was sent, as the client reports it. */
  renderedAtMs?: unknown
  /** Values of name-like fields (name, first name, username...). */
  names?: unknown[]
}

export interface SpamPolicy {
  /** Check the honeypot. Default true. */
  honeypot?: boolean
  /** The fewest seconds a person could take. 0 turns the check off. Default 3. */
  minSubmitSeconds?: number
  /** Reject a link in a name-like field. Default true. */
  rejectLinksInNames?: boolean
  /**
   * Treat a submission without the honeypot fields as automated. Default
   * false, so API clients and older forms keep working; turn it on for a
   * route only its own page posts to.
   */
  requireFields?: boolean
}

export type SpamSignal = 'honeypot' | 'too_fast' | 'link_in_name' | 'missing_fields'

const LINK_IN_TEXT = /https?:\/\/|\bwww\.|\b[a-z0-9][a-z0-9-]*\.[a-z]{2,24}\/|\b(?:bit\.ly|t\.co|tinyurl\.com|goo\.gl|t\.me|wa\.me|cutt\.ly|is\.gd|rb\.gy|ow\.ly|shorturl\.at|rebrand\.ly)\b/i

/** Whether a name-like value carries a link: a scheme, `www.`, a domain with a path, or a shortener. */
export function nameContainsLink(value: unknown): boolean {
  return typeof value === 'string' && LINK_IN_TEXT.test(value)
}

/**
 * Why a submission looks automated, or null when it does not:
 * `honeypot` (answer as if it worked, and store nothing, so the bot learns
 * nothing), `too_fast` (ask them to try again), `link_in_name` (a name
 * field holds a link) or `missing_fields` (with `requireFields`, the
 * honeypot fields never arrived).
 */
export function checkSubmissionSpam(signals: SpamSignals, policy: SpamPolicy = {}): SpamSignal | null {
  const hasTrap = signals.honeypot !== undefined && signals.honeypot !== null
  const hasTiming = signals.renderedAtMs !== undefined && signals.renderedAtMs !== null && signals.renderedAtMs !== ''
  if (policy.requireFields && (policy.honeypot ?? true) && (!hasTrap || !hasTiming))
    return 'missing_fields'
  if ((policy.honeypot ?? true) && typeof signals.honeypot === 'string' && signals.honeypot.trim() !== '')
    return 'honeypot'
  if ((policy.rejectLinksInNames ?? true) && (signals.names ?? []).some(nameContainsLink))
    return 'link_in_name'
  const minSeconds = policy.minSubmitSeconds ?? 3
  const elapsed = typeof signals.renderedAtMs === 'number' ? signals.renderedAtMs : typeof signals.renderedAtMs === 'string' && signals.renderedAtMs.trim() !== '' ? Number(signals.renderedAtMs) : undefined
  if (minSeconds > 0 && elapsed !== undefined && Number.isFinite(elapsed) && elapsed < minSeconds * 1000)
    return 'too_fast'
  return null
}

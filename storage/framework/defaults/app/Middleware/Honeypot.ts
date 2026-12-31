import { config } from '@stacksjs/config'
import { HttpError } from '@stacksjs/error-handling'
import type { SpamPolicy } from '@stacksjs/forms/spam'
import { checkSubmissionSpam } from '@stacksjs/forms/spam'
import { Middleware } from '@stacksjs/router'

/**
 * Honeypot Middleware
 *
 * Refuses a submission that a form-filling bot gave away, on any route that
 * takes one. It reads the two fields the framework's forms already send
 * (`defaults/routes/forms.ts`, `createHoneypot()`):
 *
 * - `_hp`: the value of an input people never see. Bots fill every input, so
 *   any value in it means a bot.
 * - `_renderedMs`: how long the form was open before it was sent. Nobody
 *   reads a form and types a name, an address and a password in under
 *   `config.forms.spam.minSubmitSeconds` (3 by default).
 *
 * - A link in a name field (`name`, `first_name`, `username`...): signup spam
 *   writes a URL into the name and a victim's address into the email, so the
 *   app's own welcome email delivers the link. A name never holds one.
 *
 * A request that carries neither field passes: an API client, a native app or
 * a form written before this existed is not a bot for lacking them. So the
 * middleware is safe to put on a route before its form sends the fields, and
 * it is one signal among others, not the gate. A rate limit is still the
 * route's job.
 *
 * `honeypot:strict` drops that allowance for a route only its own page posts
 * to, such as a web signup form: a submission without the fields did not come
 * from the page, it was posted straight at the endpoint, which is what
 * scripted signup spam does.
 *
 * `config.forms.spam.honeypot: false` and `minSubmitSeconds: 0` turn the two
 * checks off, here as on CMS forms.
 *
 * Usage:
 * route.post('/register', 'Actions/Auth/RegisterAction').middleware('honeypot')
 * route.post('/register', 'Actions/Auth/RegisterAction').middleware('honeypot:strict')
 * route.post('/contact', 'Actions/ContactAction').middleware('honeypot')
 *
 * In the form, `createHoneypot()` from `functions/honeypot` supplies the two
 * fields; `components/Dashboard/Auth/Register.stx` is the worked example.
 */
const HONEYPOT_FORM_REFUSAL = Symbol.for('stacks.formRefusal')

function formRefusalError(status: number, message: string): HttpError {
  const err = new HttpError(status, message)
  Object.defineProperty(err, HONEYPOT_FORM_REFUSAL, { value: { message, status } })
  return err
}

export default new Middleware({
  name: 'honeypot',
  priority: 2,

  handle(request) {
    const body = honeypotBody(request)
    const strict = honeypotParams(request).includes('strict')
    const signal = checkSubmissionSpam(
      { honeypot: body._hp, renderedAtMs: body._renderedMs, names: NAME_FIELDS.map(field => body[field]) },
      { ...((config as { forms?: { spam?: SpamPolicy } }).forms?.spam ?? {}), ...(strict ? { requireFields: true } : {}) },
    )

    // The same sentence for the trap and the missing fields, the one a
    // refused registration already answers with: a bot learns nothing about
    // which check it failed. The others tell a person exactly what to fix.
    // Tagged with `FORM_REFUSAL` so browser HTML form submissions redirect
    // back with `formError` + `old` instead of stranding the user on a dead-end page.
    if (signal === 'honeypot' || signal === 'missing_fields')
      throw formRefusalError(422, 'This could not be completed. Please check your details and try again.')
    if (signal === 'link_in_name')
      throw formRefusalError(422, 'A name can\u2019t contain a link. Please enter just your name.')
    if (signal === 'too_fast')
      throw formRefusalError(429, 'That was submitted too quickly. Please wait a moment and try again.')
  },
})

/** Fields that hold a person's name, in the spellings forms use. */
const NAME_FIELDS = ['name', 'first_name', 'last_name', 'firstName', 'lastName', 'full_name', 'fullName', 'username', 'display_name', 'displayName'] as const

/** `honeypot:strict` arrives as `request._middlewareParams.honeypot`. */
function honeypotParams(request: unknown): string[] {
  const raw = (request as { _middlewareParams?: Record<string, unknown> })._middlewareParams?.honeypot
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : []
  return list.map(value => String(value).trim().toLowerCase()).filter(Boolean)
}

function honeypotBody(request: unknown): Record<string, unknown> {
  const req = request as { all?: () => unknown, get?: (key: string) => unknown, body?: unknown }
  const all = typeof req.all === 'function' ? req.all() : undefined
  if (all && typeof all === 'object')
    return all as Record<string, unknown>
  if (typeof req.get === 'function')
    return Object.fromEntries(['_hp', '_renderedMs', ...NAME_FIELDS].map(key => [key, req.get!(key)]))

  return req.body && typeof req.body === 'object' && !(req.body instanceof ReadableStream) ? req.body as Record<string, unknown> : {}
}

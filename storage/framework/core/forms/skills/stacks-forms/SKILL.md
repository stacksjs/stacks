---
name: stacks-forms
description: Use for persisted forms, conditional fields, uploads, payments, CSV export. Covers @stacksjs/forms.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Native forms

Use the persisted form-builder API for forms managed as data. This is distinct
from browser useForm state and validation; read stacks-composables for that.

## Definitions and submissions

```ts
import { createForm, loadFormByHandle, publicDefinition, validateSubmission } from '@stacksjs/forms'
import { checkSubmissionSpam } from '@stacksjs/forms/spam'

const form = await createForm(siteId, {
  handle: 'contact',
  name: 'Contact Us',
  fields: [
    { name: 'name', label: 'Name', type: 'text', required: true },
    { name: 'email', label: 'Email', type: 'email', required: true },
  ],
})

const spam = checkSubmissionSpam({ honeypot: body._hp, renderedAtMs: body._renderedMs, names: [body.name] })
if (!spam) {
  const checked = validateSubmission(form.fields, body)
}
```

`createForm(siteId, input)` creates or updates a form by its site-scoped handle.
Re-provisioning replaces its field document; it does not merge removed fields.
Fields declare name, label, type, required status, options, conditions and width.
PostgreSQL provisioning holds a transaction-owned site lock through the complete
field-document update. Enclosing transactions keep their isolation and own
retries of their snapshots. MySQL provisioning must run outside an enclosing
transaction because its site mutex belongs to the reserved connection.
`loadFormByHandle` and `loadFormByUuid` read definitions; `publicDefinition` removes
private settings from the public projection.

Use evaluateConditions/visibleFields and validateSubmission rather than
duplicating conditional-required logic in a route. submitForm persists the
accepted input; fetchSubmissions and exportSubmissionsCsv serve administrative
reads. Supply the site identity from trusted request context. A null site id is
the single-site/global context, not a tenant identity from a client.

Public endpoints that are not persisted forms (a lead or contact form an app
stores itself) use `checkSubmissionSpam({ honeypot, renderedAtMs, names }, policy)`
from `@stacksjs/forms/spam`: `honeypot` (answer as if it worked, store nothing),
`too_fast` (under `minSubmitSeconds`, default 3), `link_in_name` (a URL, `www.`,
domain-with-path or shortener in a name field; `rejectLinksInNames`, default
on), `missing_fields` (only with `requireFields`) or null. submitForm uses the
same check with `config.forms.spam`. No CAPTCHA, no third-party script; still
rate-limit per address or IP.

The same check is a route middleware: `.middleware('honeypot')` reads `_hp`
and `_renderedMs` from the body, answers 422 for a filled trap and 429 for a
form sent too fast, 422 for a link in a name field (`name`, `first_name`,
`username`...), and passes a request that sends neither field (so API clients
keep working). `.middleware('honeypot:strict')` refuses that last case too:
use it on a web signup or contact route only its own page posts to, because
scripted signup spam posts straight at the endpoint and skips the page. `createHoneypot()` from `functions/honeypot` supplies the two
fields on the form side: feed its `set()` from a hidden input and spread its
`fields()` into the submission. `POST /register` carries it by default, and
`components/Dashboard/Auth/Register.stx` is the worked example.

## Uploads, notifications, and paid forms

Use resolveUploadLimits, checkUpload, fileFieldNamed, formUploadPrefix and
isOwnedUploadPath for the upload workflow. Do not accept an arbitrary storage
path as proof that a submitted file belongs to this form/site.
dispatchSubmissionNotifications currently sends submission email through the
configured notification/email transport; it is not a six-channel form notifier.
computeAmountCents and completeSubmissionPayment support the paid-submission
flow; verify payment through the server's provider contract, not a browser flag.

Enable/install the forms bundle and migrate its models before persistence.
Read stacks-sites, stacks-storage, stacks-payments and stacks-notifications for
their actual boundaries. Test hidden/conditional fields, upload ownership,
duplicate or invalid payments, and a different site's form identifier.

## Multi-step forms and drafts

A form with `steps` is a wizard. `activeFormSteps(form, values)` returns the steps visible for the answers so far, and `validateFormStep(form, stepIndex, values)` checks one. To let someone finish later, `saveFormDraft(store, { formUuid, stepIndex, values, resumeToken?, ttlMs? })` returns `{ draftId, token, expiresAt }`; send the signed token in the link, then `resumeFormDraft(store, token)` returns `{ ok: true, draft }` or `{ ok: false, reason: 'invalid' | 'expired' | 'form_mismatch' | 'not_found' }`. `InMemoryFormDraftStore` loses drafts on restart: implement `FormDraftStore` (`save`, `get`, `delete`) over a table or the cache in production.

## Gotchas

- Re-provisioning via `createForm` replaces the entire field document rather than merging removed fields.
- MySQL form provisioning must run outside an enclosing transaction because its site mutex lives on the reserved connection.
- Never trust a client-submitted storage path; verify with `isOwnedUploadPath` and `formUploadPrefix`.
- Use `.middleware('honeypot:strict')` on web-only signup/contact routes so bots posting without `_hp`/`_renderedMs` cannot bypass the check.
- `dispatchSubmissionNotifications` currently sends email only (not all six notification channels); verify paid form completion on the server, never via a browser flag.

Source: core/forms/src/{create,definition,conditions,validate,submissions,uploads,
notifications}.ts. Retained tests: forms.test.ts and uploads.test.ts.

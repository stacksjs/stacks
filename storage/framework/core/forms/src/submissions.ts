import type { FormDefinition, SubmissionErrors } from './types'
import { randomUUID } from 'node:crypto'
import { config } from '@stacksjs/config'
import { db, sqlDateTime } from '@stacksjs/database/runtime'
import { checkSubmissionSpam } from './spam'
import { validateSubmission } from './validate'

export interface SubmitOptions {
  ip?: string
  /** Client-reported ms the form was open; the honeypot's companion. */
  renderedAtMs?: number
  /** The hidden honeypot field's value, if the renderer included one. */
  honeypot?: string
}

export type SubmitResult
  = | { ok: true, submissionId: number, submissionUuid: string, status: 'complete' | 'pending_payment', amountCents: number | null, confirmation: string | null, redirect: string | null }
    | { ok: false, status: 422, errors: SubmissionErrors }
    | { ok: false, status: 404 | 409 | 429, message: string }

/**
 * Accept a public submission. The caller (route/action) has already resolved
 * the form for the request's site via `loadFormByUuid` - this validates,
 * spam-guards, stores, and reports what should happen next (payment or
 * confirmation). Notifications are the caller's follow-up so transports
 * never block the write.
 */
export async function submitForm(form: FormDefinition, payload: Record<string, unknown>, options: SubmitOptions = {}): Promise<SubmitResult> {
  if (form.status !== 'active')
    return { ok: false, status: 409, message: 'This form is not accepting responses.' }

  const spam = (config as { forms?: { spam?: { honeypot?: boolean, minSubmitSeconds?: number } } }).forms?.spam ?? {}

  // Honeypot: a hidden field humans never see. Filled = bot. Answer success
  // so the bot learns nothing, store nothing. Faster than a human could read
  // the form = bot too (./spam.ts).
  const spamSignal = checkSubmissionSpam(options, spam)
  if (spamSignal === 'honeypot')
    return { ok: true, submissionId: 0, submissionUuid: '', status: 'complete', amountCents: null, confirmation: form.settings.confirmation?.type === 'message' ? form.settings.confirmation.value : null, redirect: null }
  if (spamSignal === 'too_fast')
    return { ok: false, status: 429, message: 'That was submitted too quickly. Please try again.' }

  const validated = validateSubmission(form, payload)
  if (!validated.ok)
    return { ok: false, status: 422, errors: validated.errors }

  const wantsPayment = form.settings.payment && (validated.amountCents ?? 0) > 0
  const status = wantsPayment ? 'pending_payment' : 'complete'
  const uuid = randomUUID()
  const now = sqlDateTime(new Date())

  await db
    .insertInto('form_submissions')
    .values({
      uuid,
      form_id: form.id,
      site_id: form.siteId,
      data: JSON.stringify(validated.values),
      email: validated.email,
      name: validated.name,
      status,
      amount_cents: validated.amountCents,
      ip: options.ip ?? null,
      submitted_at: now,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  const row = await db
    .selectFrom('form_submissions')
    .where('uuid', '=', uuid)
    .select(['id'])
    .executeTakeFirst() as { id: number } | undefined

  const confirmation = form.settings.confirmation
  return {
    ok: true,
    submissionId: Number(row?.id ?? 0),
    submissionUuid: uuid,
    status,
    amountCents: validated.amountCents,
    confirmation: confirmation?.type === 'message' ? confirmation.value : null,
    redirect: confirmation?.type === 'redirect' ? confirmation.value : null,
  }
}

/** Flip a paid submission to complete. Called from the payment webhook. */
export async function completeSubmissionPayment(submissionUuid: string, paymentIntentId: string): Promise<boolean> {
  const now = sqlDateTime(new Date())
  const updated = await db
    .updateTable('form_submissions')
    .set({ status: 'complete', payment_intent_id: paymentIntentId, updated_at: now })
    .where('uuid', '=', submissionUuid)
    .where('status', '=', 'pending_payment')
    .execute() as unknown

  const first = Array.isArray(updated) ? updated[0] : updated
  const row = first as { changes?: number | bigint, affectedRows?: number | bigint, numAffectedRows?: number | bigint, numUpdatedRows?: number | bigint } | null | undefined
  const count = typeof updated === 'number'
    ? updated
    : Number(row?.changes ?? row?.affectedRows ?? row?.numAffectedRows ?? row?.numUpdatedRows ?? 0)
  return count > 0
}

export interface SubmissionListRow {
  id: number
  uuid: string
  values: Record<string, unknown>
  email: string | null
  name: string | null
  status: string
  amountCents: number | null
  submittedAt: string | null
}

/** Admin list, newest first. `formId` scoping is the caller's job to have authorized. */
export async function fetchSubmissions(formId: number, options: { limit?: number, offset?: number, beforeId?: number } = {}): Promise<SubmissionListRow[]> {
  let query = db
    .selectFrom('form_submissions')
    .where('form_id', '=', formId)
    .where('status', '!=', 'spam')
  if (options.beforeId !== undefined)
    query = query.where('id', '<', options.beforeId)
  const rows = await query
    .select(['id', 'uuid', 'data', 'email', 'name', 'status', 'amount_cents', 'submitted_at'])
    .orderBy('id', 'desc')
    .limit(options.limit ?? 100)
    .offset(options.offset ?? 0)
    .execute() as {
    id: number
    uuid: string
    data: string | null
    email: string | null
    name: string | null
    status: string
    amount_cents: number | null
    submitted_at: string | null
  }[]

  return rows.map(row => ({
    id: Number(row.id),
    uuid: row.uuid,
    values: (() => {
      try {
        return row.data ? JSON.parse(row.data) as Record<string, unknown> : {}
      }
      catch {
        return {}
      }
    })(),
    email: row.email,
    name: row.name,
    status: row.status,
    amountCents: row.amount_cents == null ? null : Number(row.amount_cents),
    submittedAt: row.submitted_at,
  }))
}

/**
 * Who sent a submission and what they said, for the notification mail.
 *
 * Reads the `data` column. The submit route used to do this itself and
 * selected `values` - a SQL keyword the column was deliberately never named -
 * so every submission on a form with notifications threw after its row was
 * written.
 */
export async function submissionIdentity(submissionId: number): Promise<{ email: string | null, name: string | null, values: Record<string, unknown> }> {
  const row = await db
    .selectFrom('form_submissions')
    .where('id', '=', submissionId)
    .select(['email', 'name', 'data'])
    .executeTakeFirst() as { email: string | null, name: string | null, data: string | null } | undefined

  let values: Record<string, unknown> = {}
  try {
    values = row?.data ? JSON.parse(row.data) as Record<string, unknown> : {}
  }
  catch {
    // Unreadable values only degrade the notification summary.
  }
  return { email: row?.email ?? null, name: row?.name ?? null, values }
}

function csvEscape(value: unknown): string {
  const text = value === undefined || value === null ? '' : String(value)
  // A leading =, +, -, @ (even after leading whitespace/tabs/CR) would execute
  // as a formula when the export opens in a spreadsheet.
  const defused = /^[\s\t\r\n]*[=+\-@]|^[\t\r]/.test(text) ? `'${text}` : text
  return /[",\n\r]/.test(defused) ? `"${defused.replace(/"/g, '""')}"` : defused
}

/** The full submission set as CSV: field columns in position order + the typed columns. */
export async function exportSubmissionsCsv(form: FormDefinition): Promise<string> {
  const fields = form.fields.filter(field => field.type !== 'section_break').sort((a, b) => a.position - b.position)

  const header = [...fields.map(field => field.label), 'Email', 'Name', 'Status', 'Amount', 'Submitted at']
  const lines = [header.map(csvEscape).join(',')]

  let beforeId: number | undefined
  const pageSize = 1000
  while (true) {
    const rows = await fetchSubmissions(form.id, { limit: pageSize, beforeId })
    for (const row of rows) {
      lines.push([
        ...fields.map(field => csvEscape(row.values[field.name])),
        csvEscape(row.email),
        csvEscape(row.name),
        csvEscape(row.status),
        csvEscape(row.amountCents == null ? '' : (row.amountCents / 100).toFixed(2)),
        csvEscape(row.submittedAt),
      ].join(','))
    }
    if (rows.length < pageSize) break
    beforeId = rows.at(-1)!.id
  }

  return lines.join('\n')
}

import type { CaptchaVerifier, SpamPolicy } from './spam'
import type { FormDefinition, FormFieldDefinition, SubmissionErrors } from './types'
import { randomUUID } from 'node:crypto'
import { config } from '@stacksjs/config'
import { db, getDatabaseDialect, lockRow, mutationCount, sqlDateTime, sqlHelpers, sqliteWriteOptions } from '@stacksjs/database/runtime'
import { checkSubmissionSpam, nameContainsLink, verifyFormRenderTimestamp } from './spam'
import { validateSubmission } from './validate'

export interface SubmitOptions {
  ip?: string
  /** Client-reported ms the form was open; the honeypot's companion. */
  renderedAtMs?: number
  /** HMAC-signed render timestamp token from `signFormRenderTimestamp()`. */
  renderToken?: string
  /** Override signing secret when verifying `renderToken`. */
  renderTokenSecret?: string
  /** The hidden honeypot field's value, if the renderer included one. */
  honeypot?: string
  /** CAPTCHA / Turnstile response token submitted by the client. */
  captchaToken?: string
  /** Optional pluggable CAPTCHA verifier (e.g. `createTurnstileVerifier(secret)`). */
  captchaVerifier?: CaptchaVerifier
  /** Optional spam policy override merged over `config.forms.spam`. */
  spamPolicy?: SpamPolicy
  /** Injectable clock for deterministic scheduling checks (`opensAt` / `closesAt`). */
  now?: Date
}

export type SubmitResult
  = | { ok: true, submissionId: number, submissionUuid: string, status: 'complete' | 'pending_payment', amountCents: number | null, confirmation: string | null, redirect: string | null }
    | { ok: false, status: 422, errors: SubmissionErrors }
    | { ok: false, status: 404 | 409 | 429, message: string }

function parseTimestampMs(value: string | Date | undefined): number | null {
  if (value === undefined || value === null || value === '')
    return null
  const date = value instanceof Date ? value : new Date(value)
  const ms = date.getTime()
  return Number.isFinite(ms) ? ms : null
}

function collectNameCandidates(form: FormDefinition, payload: Record<string, unknown>): Array<{ field: string, value: unknown }> {
  const candidates: Array<{ field: string, value: unknown }> = []
  const seen = new Set<string>()

  const add = (fieldName: string): void => {
    if (seen.has(fieldName) || !Object.hasOwn(payload, fieldName))
      return
    seen.add(fieldName)
    candidates.push({ field: fieldName, value: payload[fieldName] })
  }

  if (form.settings.nameField)
    add(form.settings.nameField)

  for (const field of form.fields) {
    if (field.type === 'text' && /name/i.test(field.name))
      add(field.name)
  }

  return candidates
}

/**
 * Accept a public submission. The caller (route/action) has already resolved
 * the form for the request's site via `loadFormByUuid` - this validates,
 * spam-guards, enforces submission controls, stores, and reports what should
 * happen next (payment or confirmation). Notifications are the caller's
 * follow-up so transports never block the write.
 */
export async function submitForm(form: FormDefinition, payload: Record<string, unknown>, options: SubmitOptions = {}): Promise<SubmitResult> {
  if (form.status !== 'active')
    return { ok: false, status: 409, message: 'This form is not accepting responses.' }

  const nowDate = options.now ?? new Date()
  const nowMs = nowDate.getTime()

  const opensAtMs = parseTimestampMs(form.settings.opensAt)
  if (opensAtMs !== null && nowMs < opensAtMs)
    return { ok: false, status: 409, message: 'This form is not open yet.' }

  const closesAtMs = parseTimestampMs(form.settings.closesAt)
  if (closesAtMs !== null && nowMs > closesAtMs)
    return { ok: false, status: 409, message: 'This form is no longer accepting responses.' }

  const configuredSpam = (config as { forms?: { spam?: SpamPolicy } }).forms?.spam ?? {}
  const spamPolicy: SpamPolicy = { ...configuredSpam, ...options.spamPolicy }

  let effectiveRenderedAtMs: unknown = options.renderedAtMs
  if (options.renderToken !== undefined) {
    const minElapsedMs = (spamPolicy.minSubmitSeconds ?? 3) * 1000
    const verified = verifyFormRenderTimestamp(options.renderToken, {
      minElapsedMs,
      secret: options.renderTokenSecret,
      formUuid: form.uuid,
      nowMs,
    })
    if (!verified.ok) {
      if (verified.reason === 'too_fast')
        return { ok: false, status: 429, message: 'That was submitted too quickly. Please try again.' }
      return { ok: false, status: 422, errors: { _form: 'Form session is invalid or expired. Please reload and try again.' } }
    }
    effectiveRenderedAtMs = verified.elapsedMs
  }

  const nameCandidates = collectNameCandidates(form, payload)

  // Honeypot: a hidden field humans never see. Filled = bot. Answer success
  // so the bot learns nothing, store nothing. Faster than a human could read
  // the form, links in name fields, or missing security fields = spam too.
  const spamSignal = checkSubmissionSpam({
    honeypot: options.honeypot,
    renderedAtMs: effectiveRenderedAtMs,
    names: nameCandidates.map(candidate => candidate.value),
  }, spamPolicy)

  if (spamSignal === 'honeypot')
    return { ok: true, submissionId: 0, submissionUuid: '', status: 'complete', amountCents: null, confirmation: form.settings.confirmation?.type === 'message' ? form.settings.confirmation.value : null, redirect: null }
  if (spamSignal === 'too_fast')
    return { ok: false, status: 429, message: 'That was submitted too quickly. Please try again.' }
  if (spamSignal === 'missing_fields')
    return { ok: false, status: 422, errors: { _form: 'Missing required form security fields. Please reload and try again.' } }
  if (spamSignal === 'link_in_name') {
    const offending = nameCandidates.find(candidate => nameContainsLink(candidate.value))
    const key = offending?.field ?? '_form'
    return { ok: false, status: 422, errors: { [key]: 'Links are not allowed in name fields.' } }
  }

  if (options.captchaVerifier) {
    const captchaResult = await options.captchaVerifier.verify(options.captchaToken ?? '', { remoteIp: options.ip })
    if (!captchaResult.ok)
      return { ok: false, status: 422, errors: { _captcha: 'CAPTCHA verification failed. Please try again.' } }
  }

  const validated = validateSubmission(form, payload)
  if (!validated.ok)
    return { ok: false, status: 422, errors: validated.errors }

  const wantsPayment = form.settings.payment && (validated.amountCents ?? 0) > 0
  const status = wantsPayment ? 'pending_payment' : 'complete'
  const uuid = randomUUID()
  const now = sqlDateTime(nowDate)
  const helpers = sqlHelpers(getDatabaseDialect())

  const needsFormLock = (typeof form.settings.maxSubmissions === 'number' && Number.isInteger(form.settings.maxSubmissions) && form.settings.maxSubmissions >= 0)
    || Boolean(form.settings.preventDuplicateEmail && validated.email)

  const txResult = await db.transaction(async (tx): Promise<
    | { ok: true, submissionId: number }
    | { ok: false, status: 409, message: string }
  > => {
    if (needsFormLock) {
      try {
        await lockRow(tx, 'forms', { id: form.id })
      }
      catch {
        // Test harnesses with only form_submissions table (no forms table) still serialize via sqliteWriteOptions().
      }
    }

    if (typeof form.settings.maxSubmissions === 'number' && Number.isInteger(form.settings.maxSubmissions) && form.settings.maxSubmissions >= 0) {
      const rows = await tx.unsafe(
        `SELECT COUNT(*) AS total FROM form_submissions WHERE form_id = ${helpers.param(1)} AND status != 'spam'`,
        [form.id],
      ) as unknown as Array<{ total: number | string }>
      const currentCount = Number(rows[0]?.total ?? 0)
      if (currentCount >= form.settings.maxSubmissions)
        return { ok: false, status: 409, message: 'This form has reached its maximum number of submissions.' }
    }

    if (form.settings.preventDuplicateEmail && validated.email) {
      const rows = await tx.unsafe(
        `SELECT id FROM form_submissions WHERE form_id = ${helpers.param(1)} AND status != 'spam' AND lower(email) = ${helpers.param(2)} LIMIT 1`,
        [form.id, validated.email.toLowerCase()],
      ) as unknown as Array<{ id: number | string }>
      if (rows.length > 0)
        return { ok: false, status: 409, message: 'A submission with this email address has already been received.' }
    }

    await tx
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

    const [row] = await tx
      .selectFrom('form_submissions')
      .where('uuid', '=', uuid)
      .execute() as Array<{ id: number }>

    return { ok: true, submissionId: Number(row?.id ?? 0) }
  }, sqliteWriteOptions())

  if (!txResult.ok)
    return txResult

  const confirmation = form.settings.confirmation
  return {
    ok: true,
    submissionId: txResult.submissionId,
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

  return mutationCount(updated) > 0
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

export interface ExportSubmissionsCsvStreamOptions {
  /** Form definition supplying ordered field columns (excluding section_break). */
  form?: Pick<FormDefinition, 'fields'>
  /** Explicit field definitions (overrides `form.fields`). */
  fields?: Array<Pick<FormFieldDefinition, 'name' | 'label' | 'type' | 'position'>>
  /** Prepend UTF-8 BOM (`\uFEFF`) for Excel compatibility. Default false. */
  includeBom?: boolean
  /** Include Email, Name, Status, Amount, Submitted at columns. Default true. */
  includeMetadataColumns?: boolean
}

function formatSubmissionCsvRow(
  row: SubmissionListRow,
  fields: Array<Pick<FormFieldDefinition, 'name' | 'label'>>,
  includeMetadataColumns: boolean,
): string {
  const cells = fields.map(field => csvEscape(Object.hasOwn(row.values, field.name) ? row.values[field.name] : undefined))
  if (includeMetadataColumns) {
    cells.push(
      csvEscape(row.email),
      csvEscape(row.name),
      csvEscape(row.status),
      csvEscape(row.amountCents == null ? '' : (row.amountCents / 100).toFixed(2)),
      csvEscape(row.submittedAt),
    )
  }
  return cells.join(',')
}

/**
 * Stream submissions as UTF-8 CSV chunks using a Web Standard `ReadableStream<Uint8Array>`.
 *
 * Accepts either a synchronous `Iterable` or an `AsyncIterable` of
 * `SubmissionListRow` (e.g., paginated database batches), neutralizing
 * spreadsheet formula-injection payloads on every cell without buffering the
 * entire export in memory.
 */
export function exportSubmissionsCsvStream(
  submissions: Iterable<SubmissionListRow> | AsyncIterable<SubmissionListRow>,
  options: ExportSubmissionsCsvStreamOptions = {},
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  const includeMetadataColumns = options.includeMetadataColumns ?? true
  const rawFields = options.fields ?? options.form?.fields
  const explicitFields = rawFields
    ? rawFields.filter(field => field.type !== 'section_break').sort((a, b) => a.position - b.position)
    : null

  const iterator: Iterator<SubmissionListRow> | AsyncIterator<SubmissionListRow> = Symbol.asyncIterator in submissions
    ? (submissions as AsyncIterable<SubmissionListRow>)[Symbol.asyncIterator]()
    : (submissions as Iterable<SubmissionListRow>)[Symbol.iterator]()

  let headerEmitted = false
  let resolvedFields: Array<Pick<FormFieldDefinition, 'name' | 'label'>> | null = explicitFields

  const emitHeader = (controller: ReadableStreamDefaultController<Uint8Array>, fields: Array<Pick<FormFieldDefinition, 'name' | 'label'>>): void => {
    const headerCells = [...fields.map(field => field.label)]
    if (includeMetadataColumns)
      headerCells.push('Email', 'Name', 'Status', 'Amount', 'Submitted at')
    const prefix = options.includeBom ? '\uFEFF' : ''
    controller.enqueue(encoder.encode(`${prefix}${headerCells.map(csvEscape).join(',')}`))
    headerEmitted = true
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await iterator.next()
      if (next.done) {
        if (!headerEmitted)
          emitHeader(controller, resolvedFields ?? [])
        controller.close()
        return
      }

      const row = next.value
      if (!resolvedFields) {
        resolvedFields = Object.keys(row.values ?? {}).map(name => ({ name, label: name }))
      }
      if (!headerEmitted) {
        emitHeader(controller, resolvedFields)
      }

      const line = formatSubmissionCsvRow(row, resolvedFields, includeMetadataColumns)
      controller.enqueue(encoder.encode(`\n${line}`))
    },
    async cancel() {
      if (typeof iterator.return === 'function')
        await iterator.return()
    },
  })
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
      lines.push(formatSubmissionCsvRow(row, fields, true))
    }
    if (rows.length < pageSize) break
    beforeId = rows.at(-1)!.id
  }

  return lines.join('\n')
}

/**
 * Shared plumbing for the dashboard model browser's write endpoints.
 *
 * Only the ORM path is writable. A table reachable solely through the
 * read-side SQLite fallback has no model, so it has no fillable list, no
 * casts and no observers; writing to it from a generic admin screen would
 * bypass every guarantee the ORM makes. Those rows stay read-only.
 */
import type { DashboardModelAttributeDef, DashboardModelLike, DashboardValidationRule, WritableDashboardModel } from './model-types'
import { GDPR_SUBJECT_MODEL } from '@stacksjs/orm'
import { resolveDashboardModel } from '../../../../resources/functions/dashboard/model-access'
import { SENSITIVE_MODEL_COLUMNS } from '../../../../resources/functions/dashboard/model-columns'
import { dashboardOperationalIssue } from '../dashboard-response'
import { modelApiConfiguration } from './model-api'
import { type ModelFieldDisplay, modelFieldOverrides } from './model-fields'
import { belongsToRelations } from './model-relations'

/** Never writable from a generic admin table, whatever the model declares. */
export const PROTECTED_COLUMNS: ReadonlySet<string> = new Set([
  'id',
  'uuid',
  'created_at',
  'updated_at',
  'deleted_at',
  ...SENSITIVE_MODEL_COLUMNS,
])

export function slugToPascal(str: string): string {
  return str.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join('')
}

/**
 * Model browser URLs are generated from PascalCase model names as lowercase
 * kebab-case slugs. Validate that public boundary before deriving a model or
 * table name from it.
 */
export function isValidModelSlug(str: string): boolean {
  return /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(str)
}

export interface ResolvedModel {
  Model: WritableDashboardModel
  modelName: string
}

export interface ModelResolutionError {
  error: string
  status: 400 | 404 | 405 | 500
}

export type ModelWriteOperation = 'store' | 'update' | 'destroy'

export interface ModelWriteCapabilities {
  create: boolean
  update: boolean
  destroy: boolean
  /**
   * New rows are added by invitation: the account is created and its holder
   * is mailed a link to choose their password. True for `User` when the
   * dashboard may create one, since no form can supply a password for it.
   */
  invite: boolean
  /**
   * A delete the database refuses, because other records still point at the
   * row, anonymizes it instead: its personal details are removed and the
   * records are kept. True for the model the app's erasure rules are about
   * (`User`), so the confirmation can say so before anything is pressed.
   */
  anonymize: boolean
}

/**
 * How a field is asked for in a form.
 *
 * `longtext` is prose (a description, a message body) and gets a multi-line
 * box; `json` is a structured value the app reads back, edited as text and
 * checked before it is stored; `datetime` is a moment, picked in the visitor's
 * own time zone; `relation` is another model's record, picked by name and
 * stored as its id.
 */
export type ModelFieldType = 'boolean' | 'date' | 'datetime' | 'email' | 'enum' | 'json' | 'longtext' | 'markdown' | 'number' | 'relation' | 'text' | 'upload' | 'url'

/** The kinds whose value is text, and may be given another input that produces text. */
const TEXT_KINDS: ReadonlySet<ModelFieldType> = new Set(['email', 'longtext', 'markdown', 'text', 'upload', 'url'])

export interface ModelCreateField {
  name: string
  label: string
  type: ModelFieldType
  required: boolean
  defaultValue: unknown
  options: string[]
  /** For a `relation`: the model whose records the picker lists. */
  relation?: { model: string, slug: string, label: string }
  /** What the model says under the input: its `dashboard.fields` help. */
  help?: string
  /** For an `upload`: the kinds of file that may be chosen. */
  accept?: string
  /**
   * A yes or no a trait keeps for itself, changed by a function of its own
   * and not by writing its column (`./model-switches`): the one way it can
   * be turned, when it has only one, and what is said while it cannot be.
   */
  switch?: { only?: 'off' | 'on', lockedHelp?: string }
}

export interface PreparedModelFields {
  data: Record<string, unknown>
  errors: Record<string, string[]>
}

function snakeCase(name: string): string {
  return name
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .replace(/[\s-]+/g, '_')
    .toLowerCase()
}

/** Initialisms a label keeps in capitals: "Image URL", not "Image Url". */
const INITIALISMS: ReadonlySet<string> = new Set([
  'api', 'css', 'csv', 'dns', 'html', 'id', 'ip', 'json', 'mfa', 'otp', 'pdf',
  'seo', 'sku', 'sms', 'ssl', 'tls', 'uri', 'url', 'utm', 'uuid', 'vat',
])

/** What one record of a model is called: the model's own word (`dashboard.singular`), else its class name in words. */
export function modelSingular(Model: { dashboard?: { singular?: unknown } } | null | undefined, modelName: string): string {
  const own = Model?.dashboard?.singular
  return typeof own === 'string' && own.trim() ? own.trim() : humanizeIdentifier(modelName)
}

/**
 * A model, attribute or column name as a person reads it: `SocialPost` is
 * "Social Post", `imageUrl` and `image_url` are both "Image URL", `userIds`
 * is "User IDs".
 *
 * One function for every label the model pages show. There were two, one
 * that knew "URL" and one that did not, so a field was "Image URL" on its
 * record's page and "Image Url" in its form.
 */
export function humanizeIdentifier(name: string): string {
  return name
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .replace(/[_\s-]+/g, ' ')
    .trim()
    .split(' ')
    .map((word) => {
      const lower = word.toLowerCase()
      if (INITIALISMS.has(lower))
        return lower.toUpperCase()
      if (lower.endsWith('s') && INITIALISMS.has(lower.slice(0, -1)))
        return `${lower.slice(0, -1).toUpperCase()}s`

      return word.charAt(0).toUpperCase() + word.slice(1)
    })
    .join(' ')
}

const humanize = humanizeIdentifier

/**
 * What a column is called when the model does not say: its name in words,
 * with a moment read as what happened ("Created", not "Created At").
 */
function defaultColumnLabel(column: string): string {
  if (column === 'updated_at')
    return 'Last Updated'
  // The auth trait's flag is the authenticator app alone: a passkey is a
  // second factor too, and an account's page says which it has under
  // Two-Factor (stacksjs/stacks#3601).
  if (column === 'two_factor_enabled')
    return 'Authenticator App'

  const label = humanize(column)
  return /_(?:at|on)$/.test(column) ? label.replace(/\s+(?:At|On)$/, '') : label
}

/**
 * What a field is called, on every page that names it: a list's heading, a
 * record's label, a form's input, the message under it.
 *
 * The model's own word for it (`dashboard.fields.<name>.label`), else the
 * record it points at when it is a relation the page can name, else the
 * name in words. One function, so a field is not "Joined" in the list and
 * "Created At" in the form.
 */
export function modelColumnLabel(Model: DashboardModelLike | null | undefined, name: string, relationLabel?: string): string {
  const column = snakeCase(name)
  return modelFieldOverrides(Model).fields[column]?.label ?? relationLabel ?? defaultColumnLabel(column)
}

/** How the model says a column's value is shown, when it says. */
export function modelColumnDisplay(Model: DashboardModelLike | null | undefined, name: string): ModelFieldDisplay | undefined {
  return modelFieldOverrides(Model).fields[snakeCase(name)]?.display
}

/** What one of a column's few stored values is called: the model's own words for it, else the value in words. */
export function modelValueLabel(Model: DashboardModelLike | null | undefined, name: string, value: unknown): string {
  const labels = modelColumnDisplay(Model, name)?.labels
  const stored = String(value)
  return labels && Object.hasOwn(labels, stored) ? labels[stored]! : humanizeIdentifier(stored)
}

/**
 * Derive the physical columns declared by a model when its table has no rows
 * to inspect. This mirrors model-driven migrations closely enough for the
 * generic browser to render and sort an empty model without falling back to
 * raw SQLite.
 */
export function modelSchemaColumns(Model: DashboardModelLike | null | undefined): string[] {
  const columns: string[] = []
  const add = (column: string) => {
    if (column && !columns.includes(column))
      columns.push(column)
  }

  add(snakeCase(String(Model?.primaryKey || 'id')))
  for (const name of Object.keys(Model?.attributes ?? {}))
    add(snakeCase(name))

  for (const relation of belongsToRelations(Model))
    add(relation.column)

  const traits = Model?.traits ?? {}
  if (traits.useUuid)
    add('uuid')

  if ((traits.useTimestamps ?? traits.timestampable) !== false) {
    add('created_at')
    add('updated_at')
  }

  if (traits.useSoftDeletes ?? traits.softDeletable)
    add('deleted_at')

  return columns
}

/**
 * The columns a model's list shows, from the ones its table has.
 *
 * `dashboard.columns` when the model names them, in its order; every column
 * otherwise. A name may be the attribute, the column, or a `belongsTo`
 * (`team` for `team_id`). Anything the table does not have is reported back
 * instead of drawn as an empty column, and a list of nothing but such names
 * falls back to every column: a typo should not empty the page.
 */
export function modelListColumns(Model: DashboardModelLike | null | undefined, available: string[]): { columns: string[], unknown: string[], declared: boolean } {
  const names = Model?.dashboard?.columns
  if (!Array.isArray(names) || names.length === 0)
    return { columns: available, unknown: [], declared: false }

  const relations = belongsToRelations(Model)
  const columns: string[] = []
  const unknown: string[] = []

  for (const name of names) {
    if (typeof name !== 'string' || !name.trim())
      continue

    const column = snakeCase(name.trim())
    const relation = relations.find(candidate => candidate.column === `${column}_id` || snakeCase(candidate.model) === column)
    const resolved = available.includes(column) ? column : relation && available.includes(relation.column) ? relation.column : null
    if (!resolved)
      unknown.push(name)
    else if (!columns.includes(resolved))
      columns.push(resolved)
  }

  return columns.length > 0 ? { columns, unknown, declared: true } : { columns: available, unknown, declared: false }
}

function isProtectedField(name: string): boolean {
  const column = name
    .replace(/([a-z\d])([A-Z])/g, '$1_$2')
    .toLowerCase()
  return PROTECTED_COLUMNS.has(name) || PROTECTED_COLUMNS.has(column)
}

/**
 * The attributes a new row must have that the create form cannot ask for:
 * required, with no default, and withheld from the form because they are
 * hidden or protected.
 *
 * `User.password` is the case that exists. The form leaves hidden fields out
 * on purpose, the column is NOT NULL, and so every "Create user" ended in a
 * 500 from the database after the visitor had filled the form in. A model in
 * that position needs a flow of its own (registration, an invitation), not
 * the generic form.
 */
export function uncollectableRequiredFields(Model: DashboardModelLike | null | undefined): string[] {
  const names: string[] = []

  for (const [name, definition] of Object.entries(Model?.attributes ?? {})) {
    if (!definition?.fillable || definition.default !== undefined)
      continue

    const required = definition.required === true || definition.validation?.rule?.isRequired === true
    if (required && (definition.hidden || isProtectedField(name)))
      names.push(name)
  }

  return names
}

const MODEL_WRITE_OPERATIONS: readonly ModelWriteOperation[] = ['store', 'update', 'destroy']

/**
 * The writes the dashboard offers for a model.
 *
 * `dashboard.writes` when the model names them, and otherwise the write
 * routes its `useApi` trait declares. The two are separate on purpose: the
 * API is what a client may do to its own data, the dashboard is what an
 * operator may do to anyone's. `User` keeps `update` and `destroy` off its
 * API, where they would let a caller change their own email and password
 * outside the flows that verify them, and still has to be editable here.
 *
 * Anything in the list that is not a write is ignored rather than trusted,
 * and a value that is not a list reads as unset.
 */
export function modelDashboardWrites(Model: DashboardModelLike | null | undefined): ModelWriteOperation[] {
  const declared = Model?.dashboard?.writes
  const source: unknown[] = Array.isArray(declared) ? declared : modelApiConfiguration(Model).routes
  return MODEL_WRITE_OPERATIONS.filter(operation => source.includes(operation))
}

/** Whether rows of this model are the accounts people sign in with. */
export function isAccountModel(Model: DashboardModelLike | null | undefined): boolean {
  const traits = Model?.traits ?? {}
  return Boolean(traits.useAuth ?? traits.authenticatable)
}

export function modelWriteCapabilities(Model: DashboardModelLike | null | undefined): ModelWriteCapabilities {
  const writes = modelDashboardWrites(Model)
  return {
    // Being allowed to create is not enough: the form has to be able to
    // supply every field a new row requires.
    create: writes.includes('store') && uncollectableRequiredFields(Model).length === 0,
    update: writes.includes('update'),
    destroy: writes.includes('destroy'),
    // The invitation mails the framework's account-setup link, which is the
    // `users` table's, so this is `User` and not every model with `useAuth`.
    invite: writes.includes('store') && Model?.name === 'User' && isAccountModel(Model),
    anonymize: writes.includes('destroy') && isErasureSubject(Model),
  }
}

/**
 * Whether this is the model the app's erasure rules are about: the person a
 * data-subject request names, whose rows every other model's `gdpr` trait
 * says to delete, anonymize or keep. `User`, by `GDPR_SUBJECT_MODEL`.
 */
export function isErasureSubject(Model: DashboardModelLike | null | undefined): boolean {
  return Model?.name === GDPR_SUBJECT_MODEL
}

/**
 * Field errors for a write the database refused as a duplicate.
 *
 * The driver names the constraint, not the field, and not in one spelling
 * across SQLite, MySQL and Postgres. The model does know which of the columns
 * being written it marks `unique`, and that is who the message is for: the
 * one unique field in the request is the duplicate. With several, each is
 * named, because any of them may be. Keyed by attribute name, like every
 * other field error these endpoints return.
 */
export function duplicateFieldErrors(Model: DashboardModelLike | null | undefined, columns: string[], error?: unknown): Record<string, string[]> {
  const combination = duplicateIndexErrors(Model, columns, error)
  if (Object.keys(combination).length > 0)
    return combination

  const errors: Record<string, string[]> = {}

  for (const [name, definition] of Object.entries(Model?.attributes ?? {})) {
    if (definition?.unique === true && columns.includes(snakeCase(name)))
      errors[name] = [`${modelColumnLabel(Model, name)} is already in use.`]
  }

  return errors
}

/**
 * The refusal of a unique index over several columns: a team member's
 * (team, user). No one field is in use; the pair is. Found by the dashboard's
 * end-to-end tests (stacksjs/stacks#3319): adding a team a user already
 * belonged to said only "The model record could not be created."
 *
 * Which index refused it is read off the driver's error: Postgres and MySQL
 * name the index, and Postgres's detail and SQLite's message name the
 * columns. Without a match nothing is claimed, and the save reports a failure
 * as before.
 */
function duplicateIndexErrors(Model: DashboardModelLike | null | undefined, columns: string[], error: unknown): Record<string, string[]> {
  const said = sqlErrorText(error)
  if (!said)
    return {}

  const relations = belongsToRelations(Model)

  for (const index of (Model?.indexes ?? []) as Array<{ name?: unknown, columns?: unknown, unique?: unknown }>) {
    if (index?.unique !== true || !Array.isArray(index.columns) || index.columns.length < 2)
      continue

    const indexColumns = index.columns.map(column => snakeCase(String(column)))
    if (!indexColumns.every(column => columns.includes(column)))
      continue

    const named = (typeof index.name === 'string' && said.includes(index.name))
      || indexColumns.every(column => new RegExp(`(^|[^a-z0-9])${column}([^a-z0-9]|$)`, 'i').test(said))
    if (!named)
      continue

    const attributes = Object.keys((Model?.attributes ?? {}) as Record<string, unknown>)
    const fields = indexColumns.map(column => relations.find(relation => relation.column === column)?.field
      ?? attributes.find(name => snakeCase(name) === column) ?? column)
    const labels = indexColumns.map((column, at) => {
      const relation = relations.find(candidate => candidate.column === column)
      return (relation ? humanizeIdentifier(relation.model) : modelColumnLabel(Model, fields[at]!)).toLowerCase()
    })
    // On the first field only: the form shows one message per row, and
    // repeating it on each column of the pair would say it twice.
    return { [fields[0]!]: [`That ${labels.join(' and ')} combination is already in use.`] }
  }

  return {}
}

/** Everything a driver says about a refused write, where it may name an index or its columns. */
function sqlErrorText(error: unknown): string {
  const e = error as { message?: unknown, detail?: unknown, constraint?: unknown, constraint_name?: unknown, cause?: unknown }
  const own = [e?.message, e?.detail, e?.constraint, e?.constraint_name].filter(part => typeof part === 'string').join(' ')
  return e?.cause && e.cause !== error ? `${own} ${sqlErrorText(e.cause)}` : own
}

/** Rule names the migrations store as a moment: a `timestamp` or `datetime` column. */
const MOMENT_RULES: ReadonlySet<string> = new Set(['timestamp', 'timestampTz', 'datetime'])

/** Rule names stored as a number, and refused when sent as a string. */
const NUMBER_RULES: ReadonlySet<string> = new Set(['number', 'integer', 'float', 'unix'])

/**
 * How a model attribute is asked for in a form, from its validation rule.
 *
 * Three of these used to be wrong in ways that failed on save, not only in
 * how they looked. A `timestamp` was a number box, though its column is a
 * timestamp and the number it invited was refused by the database. A `float`
 * and a `unix` time were text boxes, and the text they sent was refused by
 * their own rule. And prose and JSON shared one line of text with a name.
 */
export function modelFieldType(name: string, definition: DashboardModelAttributeDef | null | undefined): ModelFieldType {
  const rule = definition?.validation?.rule
  const ruleName = String(rule?.name || definition?.type || 'string')
  const declared = String(definition?.type || '').toLowerCase()
  if ((Array.isArray(rule?.allowedValues) && rule.allowedValues.length > 0) || ruleName === 'enum')
    return 'enum'
  if (ruleName === 'boolean')
    return 'boolean'
  if (NUMBER_RULES.has(ruleName))
    return 'number'
  if (ruleName === 'date')
    return 'date'
  if (MOMENT_RULES.has(ruleName))
    return 'datetime'
  if (ruleName === 'json' || declared === 'json' || declared === 'jsonb')
    return 'json'
  // The attribute's own `type: 'text'` is what makes its column TEXT and not a
  // short string: the model saying the value is long.
  if (ruleName === 'text' || declared === 'text')
    return 'longtext'
  if (name.toLowerCase().includes('email'))
    return 'email'

  return 'text'
}

export function modelCreateFields(Model: DashboardModelLike | null | undefined): ModelCreateField[] {
  const fields: ModelCreateField[] = []
  const attributes = Model?.attributes ?? {}
  const overrides = modelFieldOverrides(Model).fields

  for (const [name, definition] of Object.entries(attributes)) {
    if (!definition?.fillable || definition.hidden || isProtectedField(name))
      continue

    const rule = definition.validation?.rule
    const options = Array.isArray(rule?.allowedValues) ? rule.allowedValues.map(String) : []
    const override = overrides[snakeCase(name)]
    const derived = modelFieldType(name, definition)
    // Another input is only ever another way to type text: what a value is
    // stays the rule's to say, so a number is never asked for as prose.
    const type = override?.input && TEXT_KINDS.has(derived) ? override.input : derived

    fields.push({
      name,
      label: modelColumnLabel(Model, name),
      type,
      required: definition.required === true || rule?.isRequired === true,
      defaultValue: definition.default ?? (type === 'boolean' ? false : ''),
      options,
      ...(override?.help ? { help: override.help } : {}),
      ...(type === 'upload' && override?.accept ? { accept: override.accept } : {}),
    })
  }

  // A `belongsTo` is asked for as the record it points at, by name. Whether
  // the model also spells the key out as an attribute (`userId`) or leaves it
  // to the relation, it is one field, and it is the picker.
  for (const relation of belongsToRelations(Model)) {
    if (isProtectedField(relation.field))
      continue

    const declaredAttribute = attributes[relation.field] ?? attributes[relation.column]
    if (declaredAttribute && (!declaredAttribute.fillable || declaredAttribute.hidden))
      continue

    const help = overrides[relation.column]?.help
    const asRelation = {
      type: 'relation' as const,
      label: modelColumnLabel(Model, relation.column, humanize(relation.model)),
      relation: { model: relation.model, slug: relation.slug, label: humanize(relation.model) },
      ...(help ? { help } : {}),
    }
    const declared = fields.find(field => field.name === relation.field || field.name === relation.column)

    if (declared) {
      Object.assign(declared, asRelation, { name: relation.field, options: [] })
      continue
    }

    fields.push({ name: relation.field, required: false, defaultValue: '', options: [], ...asRelation })
  }

  return fields.sort((left, right) => {
    const leftOrder = (attributes[left.name] ?? attributes[snakeCase(left.name)])?.order ?? Number.MAX_SAFE_INTEGER
    const rightOrder = (attributes[right.name] ?? attributes[snakeCase(right.name)])?.order ?? Number.MAX_SAFE_INTEGER
    return leftOrder - rightOrder
  })
}

/**
 * What is wrong with a model's `dashboard.fields`, in words that name the
 * field: a setting that cannot be read, a name the model does not have, an
 * input asked of a field that is not text. `tableColumns` are the columns a
 * row of the table was seen to carry, when one was read.
 */
export function modelFieldProblems(Model: DashboardModelLike | null | undefined, tableColumns: string[] = []): string[] {
  const { fields, problems } = modelFieldOverrides(Model)
  const found = [...problems]
  // The model's own, and the ones its table is seen to have: a trait can add
  // a column the definition does not list (`email_verified_at`).
  const columns = new Set([...modelSchemaColumns(Model), ...tableColumns])
  const attributes = Object.fromEntries(Object.entries((Model?.attributes ?? {}) as Record<string, any>).map(([name, definition]) => [snakeCase(name), [name, definition] as const]))

  for (const [column, override] of Object.entries(fields)) {
    const called = `'${override.declared}'`

    if (!columns.has(column)) {
      found.push(`${called} is not a field of the model`)
      continue
    }

    if (override.input) {
      const attribute = attributes[column]
      const derived = attribute ? modelFieldType(attribute[0], attribute[1]) : null
      // A column a trait or a relation adds is not one of the model's own
      // attributes, so no form asks for it as text.
      if (!derived)
        found.push(`${called} asks for the '${override.input}' input, but it is not an attribute the forms ask for`)
      else if (!TEXT_KINDS.has(derived))
        found.push(`${called} asks for the '${override.input}' input, but it is not a field of text (it is asked for as ${derived})`)
    }

    const currency = override.display?.currencyColumn
    if (currency && !columns.has(currency))
      found.push(`${called} names '${currency}' as its currency field, which the model does not have`)
  }

  return found
}

/** Physical database columns accepted by the model's generic update API. */
export function modelWritableColumns(Model: DashboardModelLike | null | undefined): string[] {
  return modelCreateFields(Model).map(field => snakeCase(field.name))
}

/** Check the local day before Date can roll an impossible day into the next month. */
export function isModelDate(value: unknown, withTime = false): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:$|[T ])/i.test(value))
    return false

  const day = value.slice(0, 10)
  const date = new Date(day)
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day)
    return false

  return withTime ? Number.isFinite(Date.parse(value)) : value === day
}

/** A moment as the framework stores one: UTC, `YYYY-MM-DD HH:MM:SS`. */
function storedMoment(date: Date): string {
  return date.toISOString().slice(0, 19).replace('T', ' ')
}

function normalizeModelValue(type: ModelCreateField['type'], value: unknown, rule?: DashboardValidationRule): unknown {
  if (type === 'relation')
    return value === '' || value == null ? null : parseRowId(value) ?? value

  if (type === 'number') {
    if (value === '' || value === null || value === undefined)
      return null

    return typeof value === 'string' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())
      ? Number(value)
      : value
  }

  if (type === 'boolean') {
    if (value === '' || value === null || value === undefined)
      return null
    if (value === true || value === 1 || value === '1' || value === 'true' || value === 'on')
      return true
    if (value === false || value === 0 || value === '0' || value === 'false' || value === 'off')
      return false

    return value
  }

  if (type === 'datetime' && typeof value === 'string' && value.trim()) {
    // The form sends the instant with its offset, so the visitor's zone is
    // already accounted for. Stored the way the framework writes every other
    // timestamp; a `T` and a `Z` are not a datetime to MySQL. The one rule
    // that keeps a zone gets the full ISO string it asks for.
    const moment = new Date(value)
    if (Number.isNaN(moment.getTime()))
      return value

    return rule?.name === 'timestampTz' ? moment.toISOString() : storedMoment(moment)
  }

  if (type === 'json' && value !== null && value !== undefined && typeof value !== 'string') {
    // An API caller may send the value itself; the rule and the column take text.
    return JSON.stringify(value)
  }

  return value
}

export function isSafeUploadUrl(value: unknown): boolean {
  if (typeof value !== 'string')
    return false

  const trimmed = value.trim()
  if (!trimmed || /[\u0000-\u001F\u007F]/.test(trimmed))
    return false
  if (trimmed.startsWith('/'))
    return !trimmed.startsWith('//') && !trimmed.includes('\\')

  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  }
  catch {
    return false
  }
}

function normalizeValidationValue(rule: DashboardValidationRule | undefined, value: unknown): unknown {
  if (typeof value !== 'string')
    return value

  if (rule?.name === 'date') {
    return new Date(value)
  }

  if (rule?.name === 'datetime') {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? value : parsed
  }

  return value
}

/**
 * Filter, coerce and validate fields through the model definition. Both
 * camelCase attribute names and snake_case database columns are accepted.
 * Partial mode validates only supplied fields for PATCH requests.
 */
export function prepareModelFields(
  Model: DashboardModelLike | null | undefined,
  body: Record<string, unknown>,
  partial = false,
  /** Relation fields whose model is keyed by a string it declares ({@link stringKeyedRelations}). */
  stringKeyed: ReadonlySet<string> = new Set(),
): PreparedModelFields {
  const data: Record<string, unknown> = {}
  const errors: Record<string, string[]> = {}
  const attributes = Model?.attributes ?? {}

  for (const field of modelCreateFields(Model)) {
    const column = snakeCase(field.name)
    const hasAttribute = Object.prototype.hasOwnProperty.call(body, field.name)
    const hasColumn = Object.prototype.hasOwnProperty.call(body, column)

    if (!hasAttribute && !hasColumn) {
      if (!partial && field.required)
        errors[field.name] = [`${field.label} is required.`]
      continue
    }

    const definition = attributes[field.name] ?? attributes[column]
    const rawValue = hasAttribute ? body[field.name] : body[column]
    // A link to a record keyed by a string it declares keeps that string.
    const keyedByString = field.type === 'relation' && stringKeyed.has(field.name)
    const value = keyedByString
      ? (rawValue === '' || rawValue === null || rawValue === undefined ? null : parseStringKey(rawValue) ?? rawValue)
      : normalizeModelValue(field.type, rawValue, definition?.validation?.rule)

    if ((value === '' || value === null || value === undefined) && field.required) {
      errors[field.name] = [`${field.label} is required.`]
      continue
    }

    if ((value === '' || value === null || value === undefined) && !field.required) {
      if (partial) {
        data[field.name] = value === '' && definition?.nullable === false ? '' : null
      }
      else if (rawValue === null && definition?.default !== undefined && definition?.nullable !== false) {
        data[field.name] = null
      }
      continue
    }

    if ((field.type === 'date' || field.type === 'datetime') && !isModelDate(rawValue, field.type === 'datetime')) {
      errors[field.name] = [`${field.label} must be a valid ${field.type === 'date' ? 'date' : 'date and time'}.`]
      continue
    }

    if (field.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
      errors[field.name] = [`${field.label} must be a number within the supported range.`]
      continue
    }

    if (field.type === 'boolean' && typeof value !== 'boolean') {
      errors[field.name] = [`${field.label} must be true or false.`]
      continue
    }

    if (field.type === 'json' && typeof value === 'string') {
      try {
        JSON.parse(value)
      }
      catch {
        errors[field.name] = [`${field.label} must be valid JSON.`]
        continue
      }
    }

    // An id is a whole number above zero, whatever else the field's own rule
    // allows, unless the record it points at is keyed by a string (stacksjs/stacks#3350).
    // Whether that record exists is the database's to say.
    const validLink = keyedByString
      ? rowKeyShape(value) !== null
      : typeof value === 'number' && Number.isSafeInteger(value) && value > 0

    if (field.type === 'relation' && !validLink) {
      errors[field.name] = [`${field.label} must be chosen from the list.`]
      continue
    }

    if (field.type === 'upload' && !isSafeUploadUrl(value)) {
      errors[field.name] = [`${field.label} must be an http(s) URL or a relative upload path.`]
      continue
    }

    const rule = definition?.validation?.rule

    if (rule && typeof rule.validate === 'function') {
      const result = rule.validate(normalizeValidationValue(rule, value))

      if (!result?.valid && Array.isArray(result?.errors)) {
        errors[field.name] = result.errors.map(error =>
          (error?.code ? definition?.validation?.message?.[error.code] : undefined) ?? error?.message ?? 'Invalid value.',
        )
        continue
      }
    }

    data[field.name] = value
  }

  return { data, errors }
}

/**
 * Resolve a URL slug to a writable model, preferring the global the ORM
 * injects (the same object the rest of the dashboard queries, so scopes,
 * casts and observers all apply) over the path-map lookup.
 */
export async function resolveWritableModel(slug: string, operation?: ModelWriteOperation): Promise<ResolvedModel | ModelResolutionError> {
  if (!isValidModelSlug(slug))
    return { error: 'Model slug must be lowercase kebab-case.', status: 400 }

  const modelName = slugToPascal(slug)
  let Model: DashboardModelLike | null

  try {
    Model = await resolveDashboardModel(modelName) as DashboardModelLike | null
  }
  catch (error) {
    return {
      error: dashboardOperationalIssue(error, `${modelName} could not be loaded.`, `resolveWritableModel.${operation || 'read'}`),
      status: 500,
    }
  }

  if (!Model || typeof Model.find !== 'function')
    return { error: `No ORM model named ${modelName}. Rows from tables without a model are read-only.`, status: 404 }

  if (operation) {
    if (!modelDashboardWrites(Model).includes(operation)) {
      const verb = { store: 'created', update: 'edited', destroy: 'deleted' }[operation]
      return { error: `${modelName} records cannot be ${verb} from the dashboard: the model allows it in neither \`dashboard.writes\` nor its \`useApi\` routes.`, status: 405 }
    }

    if (operation === 'store') {
      const missing = uncollectableRequiredFields(Model)
      if (missing.length > 0) {
        return {
          error: `${modelName} records cannot be created from the dashboard: ${missing.map(humanize).join(', ')} ${missing.length === 1 ? 'is' : 'are'} required and the create form does not collect ${missing.length === 1 ? 'it' : 'them'}.${modelWriteCapabilities(Model).invite ? ' Invite the user instead.' : ''}`,
          status: 405,
        }
      }
    }
  }

  return { Model: Model as WritableDashboardModel, modelName }
}

/** A row's key as a route names it: an auto-increment number, or a declared key's own value. */
export type RowKey = number | string

/** The column a model's rows are keyed by: its declared `primaryKey`, else `id`. */
export function modelRowKey(Model: DashboardModelLike | null | undefined): string {
  return snakeCase(String(Model?.primaryKey || 'id'))
}

/**
 * The row key a dashboard route names, for this model (stacksjs/stacks#3350).
 *
 * An auto-incrementing key, `id` or a declared one, is a positive integer:
 * Postgres will not compare an integer column with a string. A key the model
 * declares with `autoIncrement: false` (`worker_id`, a slug, a UUID) is its
 * value as given, up to 512 characters.
 */
export function parseRowKey(Model: DashboardModelLike | null | undefined, raw: unknown): RowKey | null {
  if (Model?.autoIncrement !== false)
    return parseRowId(raw)

  return parseStringKey(raw)
}

function parseStringKey(raw: unknown): string | null {
  const value = rowKeyShape(raw)
  return value === null ? null : String(value)
}

/**
 * The relation fields of a model whose related model is keyed by a string it
 * declares (`autoIncrement: false`): those links are that string, not a number.
 */
export async function stringKeyedRelations(Model: DashboardModelLike | null | undefined): Promise<Set<string>> {
  const keyed = new Set<string>()

  for (const relation of belongsToRelations(Model)) {
    const Related = await resolveDashboardModel(relation.model).catch(() => null)
    if (Related?.autoIncrement === false)
      keyed.add(relation.field)
  }

  return keyed
}

/**
 * A row key's shape, before the model it belongs to is known: a positive
 * integer, or a non-empty string of at most 512 characters. Read against the
 * model with {@link parseRowKey} once it is.
 */
export function rowKeyShape(raw: unknown): RowKey | null {
  if (typeof raw === 'number')
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null

  return typeof raw === 'string' && raw.length > 0 && raw.length <= 512 ? raw : null
}

export function parseRowId(raw: unknown): number | null {
  if (typeof raw !== 'string' && typeof raw !== 'number')
    return null

  const text = String(raw)
  if (!/^[1-9]\d*$/.test(text))
    return null

  const id = Number(text)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

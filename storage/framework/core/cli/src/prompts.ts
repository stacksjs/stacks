/**
 * Prompts module for CLI interactions — Laravel Prompts-grade interactive TUI
 * with graceful non-TTY fallbacks, inline validation, fluent multi-step forms,
 * and deterministic test mocking.
 */

import type { Interface } from 'node:readline'
import process from 'node:process'
import { createInterface } from 'node:readline'
import { formatTable, progress, table } from './terminal'
import { bold, cyan, dim, green, red, yellow } from './utils'

// ============================================================================
// Public Types
// ============================================================================

export type PromptValidationResult = boolean | string | undefined | null
export type PromptValidator<T = string> = (value: T) => PromptValidationResult | Promise<PromptValidationResult>

export interface Choice<T = string> {
  value: T
  label: string
  hint?: string
  description?: string
}

export type ChoiceItem<T = string> = Choice<T> | (T & string)

export type ChoiceInput<T = string> =
  | ReadonlyArray<ChoiceItem<T>>
  | Readonly<Record<T & string, string>>

export interface ConfirmOptions {
  message: string
  initial?: boolean
  default?: boolean
  yes?: string
  no?: string
  name?: string
}

export interface TextOptions {
  message: string
  initial?: string
  default?: string
  placeholder?: string
  validate?: PromptValidator<string>
  name?: string
}

export interface PasswordOptions {
  message: string
  placeholder?: string
  /** Character printed per typed character in TTY raw mode. Defaults to `'*'`. Pass `''` for hidden input. */
  mask?: string
  validate?: PromptValidator<string>
  name?: string
}

export interface SelectOptions<T = string> {
  message: string
  choices?: ReadonlyArray<ChoiceItem<T>>
  /** Laravel Prompts alias for `choices` (array of choices, strings, or key→label record). */
  options?: ChoiceInput<T>
  initial?: number
  default?: NoInfer<T>
  scroll?: number
  validate?: PromptValidator<NoInfer<T>>
  name?: string
}

export interface MultiSelectOptions<T = string> {
  message: string
  choices?: ReadonlyArray<ChoiceItem<T>>
  /** Laravel Prompts alias for `choices` (array of choices, strings, or key→label record). */
  options?: ChoiceInput<T>
  initial?: number | readonly number[]
  default?: readonly NoInfer<T>[]
  required?: boolean | string
  scroll?: number
  validate?: PromptValidator<NoInfer<T>[]>
  name?: string
}

export interface SearchOptions<T = string> {
  message: string
  placeholder?: string
  options: (query: string) => Promise<ReadonlyArray<ChoiceItem<T>>> | ReadonlyArray<ChoiceItem<T>>
  scroll?: number
  validate?: PromptValidator<NoInfer<T>>
  name?: string
}

export interface MultiSearchOptions<T = string> {
  message: string
  placeholder?: string
  options: (query: string) => Promise<ReadonlyArray<ChoiceItem<T>>> | ReadonlyArray<ChoiceItem<T>>
  required?: boolean | string
  scroll?: number
  validate?: PromptValidator<NoInfer<T>[]>
  name?: string
}

export interface SuggestOptions {
  message: string
  options: ReadonlyArray<string> | ((query: string) => Promise<ReadonlyArray<string>> | ReadonlyArray<string>)
  placeholder?: string
  default?: string
  initial?: string
  scroll?: number
  validate?: PromptValidator<string>
  name?: string
}

export interface TextareaOptions {
  message: string
  default?: string
  initial?: string
  placeholder?: string
  rows?: number
  validate?: PromptValidator<string>
  name?: string
}

export interface FormStepControl {
  /** Rewind the form by `steps` previous executed steps (default 1). */
  back: (steps?: number) => typeof FORM_BACK
}

export interface FormStepOptions<T extends Record<string, unknown> = Record<string, unknown>> {
  /** Conditional predicate; when false, the step is skipped. */
  when?: (responses: T) => boolean | Promise<boolean>
  /** When true, rolling back passes over this step instead of stopping on it. */
  ignoreWhenReverting?: boolean
}

export type FormStepValue<Opts, T extends Record<string, unknown>> = Opts | ((responses: T) => Opts)

export const FORM_BACK: unique symbol = Symbol('stacks-prompt-form-back')

// ============================================================================
// Mock / Test Queue
// ============================================================================

let mockQueue: unknown[] | null = null

/**
 * Queue deterministic scripted responses for CLI prompts in unit tests.
 * Call `restorePrompts()` in `afterEach` / `finally` to restore live I/O.
 */
export function mockPrompts(responses: ReadonlyArray<unknown>): void {
  mockQueue = [...responses]
}

/**
 * Clear any mocked prompt queue and restore live terminal interaction.
 */
export function restorePrompts(): void {
  mockQueue = null
}

function isMocked(): boolean {
  return mockQueue !== null
}

function nextMockResponse(kind: string, context: unknown): unknown {
  if (!mockQueue)
    throw new Error(`No mock prompt queue active for ${kind}`)
  if (mockQueue.length === 0)
    throw new Error(`Mock prompt queue exhausted while waiting for ${kind} response`)

  const entry = mockQueue.shift()
  return typeof entry === 'function' ? (entry as (ctx: unknown) => unknown)(context) : entry
}

// ============================================================================
// Readline & Terminal Lifecycle (strictly lazy — never touches stdin on import)
// ============================================================================

let globalRl: Interface | null = null

function getGlobalRl(): Interface {
  if (!globalRl) {
    const isTTY = process.stdin.isTTY && process.stdout.isTTY

    globalRl = createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: isTTY,
    })

    // Drop the cached interface once it closes so a subsequent prompt after
    // EOF builds a fresh interface and settles cleanly instead of throwing
    // ERR_USE_AFTER_CLOSE.
    globalRl.once('close', () => {
      globalRl = null
    })
  }

  return globalRl
}

function releaseGlobalRl(): void {
  if (globalRl) {
    globalRl.close()
    globalRl = null
  }
}

/**
 * Sentinel for "stdin ended before an answer arrived".
 */
const EOF = Symbol('stdin-eof')

function readLineOrEof(prompt: string): Promise<string | typeof EOF> {
  return new Promise((resolve) => {
    const rl = getGlobalRl()
    let settled = false

    const finish = (answer: string | typeof EOF) => {
      if (settled)
        return

      settled = true
      rl.off('close', onClose)
      rl.off('SIGINT', onInterrupt)
      resolve(answer)
    }

    const onClose = () => finish(EOF)

    // Only an active prompt owns this exit.
    const onInterrupt = () => {
      console.log('\n')
      process.exit(130)
    }

    rl.once('close', onClose)
    rl.once('SIGINT', onInterrupt)

    try {
      rl.question(prompt, finish)
    }
    catch {
      finish(EOF)
    }
  })
}

/**
 * Whether asking a question is possible and permitted right now.
 */
export function promptsAreInteractive(): boolean {
  if (process.argv.includes('--no-interaction'))
    return false

  // Some CI providers allocate a TTY, so `isTTY` alone is not the answer.
  if (process.env.CI)
    return false

  return Boolean(process.stdin.isTTY && process.stdout.isTTY)
}

function canUseRawTty(): boolean {
  return promptsAreInteractive() && typeof process.stdin.setRawMode === 'function'
}

/**
 * Read a line, treating EOF as an empty answer.
 */
async function readLine(prompt: string): Promise<string> {
  if (!promptsAreInteractive())
    return ''

  const answer = await readLineOrEof(prompt)
  return answer === EOF ? '' : answer
}

// ============================================================================
// Validation & Choice Normalization Helpers
// ============================================================================

async function runValidation<T>(
  validator: PromptValidator<T> | undefined,
  value: T,
): Promise<string | null> {
  if (!validator)
    return null

  const result = await validator(value)
  if (result === true || result === undefined || result === null || result === '')
    return null
  if (typeof result === 'string')
    return result

  return 'Invalid input. Please try again.'
}

function printValidationError(message: string): void {
  process.stderr.write(`${red(`✗ ${message}`)}\n`)
}

function normalizeChoices<T>(input?: ChoiceInput<T>): Choice<T>[] {
  if (!input)
    return []

  if (Array.isArray(input)) {
    return input.map((item) => {
      if (typeof item === 'string')
        return { value: item as unknown as T, label: item }

      return item as Choice<T>
    })
  }

  return Object.entries(input as Record<string, string>).map(([value, label]) => ({
    value: value as unknown as T,
    label: String(label),
  }))
}

function resolveChoices<T>(options: { choices?: ReadonlyArray<ChoiceItem<T>>, options?: ChoiceInput<T> }): Choice<T>[] {
  if (options.choices !== undefined)
    return normalizeChoices<T>(options.choices)

  return normalizeChoices<T>(options.options)
}

function resolveMockChoiceValue<T>(raw: unknown, choices: Choice<T>[]): T {
  const exact = choices.find(c => c.value === raw)
  if (exact)
    return exact.value

  const byLabel = choices.find(c => c.label === raw)
  if (byLabel)
    return byLabel.value
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= choices.length)
    return choices[raw - 1]!.value

  return raw as T
}

function resolveMockMultiValues<T>(raw: unknown, choices: Choice<T>[]): T[] {
  const items = Array.isArray(raw) ? raw : [raw]
  return items.map(item => resolveMockChoiceValue(item, choices))
}

function normalizeConfirm(answer: string, defaultValue: boolean): boolean {
  const normalized = answer.toLowerCase().trim()
  if (!normalized)
    return defaultValue
  if (normalized === 'y' || normalized === 'yes' || normalized === 'true' || normalized === '1')
    return true
  if (normalized === 'n' || normalized === 'no' || normalized === 'false' || normalized === '0')
    return false

  return defaultValue
}

// ============================================================================
// Low-Level Raw-Mode Keypress Driver (TTY only)
// ============================================================================

const HIDE_CURSOR = '\x1B[?25l'
const SHOW_CURSOR = '\x1B[?25h'

interface ParsedKey {
  name: string
  ctrl: boolean
  sequence: string
}

function parseKeypress(chunk: Buffer | string): ParsedKey[] {
  const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  const keys: ParsedKey[] = []
  let i = 0

  while (i < str.length) {
    const ch = str[i]!

    // Escape sequences (arrow keys, home/end, delete, etc.)
    if (ch === '\x1B') {
      if (str[i + 1] === '[' && i + 2 < str.length) {
        const code = str[i + 2]!
        if (code === 'A') { keys.push({ name: 'up', ctrl: false, sequence: '\x1B[A' }); i += 3; continue }
        if (code === 'B') { keys.push({ name: 'down', ctrl: false, sequence: '\x1B[B' }); i += 3; continue }
        if (code === 'C') { keys.push({ name: 'right', ctrl: false, sequence: '\x1B[C' }); i += 3; continue }
        if (code === 'D') { keys.push({ name: 'left', ctrl: false, sequence: '\x1B[D' }); i += 3; continue }
        if (code === 'H') { keys.push({ name: 'home', ctrl: false, sequence: '\x1B[H' }); i += 3; continue }
        if (code === 'F') { keys.push({ name: 'end', ctrl: false, sequence: '\x1B[F' }); i += 3; continue }
        if (code === '3' && str[i + 3] === '~') { keys.push({ name: 'delete', ctrl: false, sequence: '\x1B[3~' }); i += 4; continue }
      }

      keys.push({ name: 'escape', ctrl: false, sequence: '\x1B' })
      i += 1
      continue
    }

    if (ch === '\u0003') { keys.push({ name: 'c', ctrl: true, sequence: ch }); i += 1; continue }
    if (ch === '\u0004') { keys.push({ name: 'd', ctrl: true, sequence: ch }); i += 1; continue }
    if (ch === '\u0013') { keys.push({ name: 's', ctrl: true, sequence: ch }); i += 1; continue }

    if (ch === '\r' || ch === '\n') {
      keys.push({ name: 'return', ctrl: false, sequence: ch })
      // Consume \r\n pair as a single return
      i += (ch === '\r' && str[i + 1] === '\n') ? 2 : 1
      continue
    }

    if (ch === '\u007F' || ch === '\b') { keys.push({ name: 'backspace', ctrl: false, sequence: ch }); i += 1; continue }
    if (ch === '\t') { keys.push({ name: 'tab', ctrl: false, sequence: ch }); i += 1; continue }
    if (ch === ' ') { keys.push({ name: 'space', ctrl: false, sequence: ch }); i += 1; continue }

    keys.push({ name: ch, ctrl: false, sequence: ch })
    i += 1
  }

  return keys
}

async function runRawSession<T>(
  render: () => string[],
  onKey: (key: ParsedKey) => Promise<{ done: true, value: T } | { done: false } | void> | { done: true, value: T } | { done: false } | void,
  options: { hideCursor?: boolean } = {},
): Promise<T> {
  releaseGlobalRl()
  const stdin = process.stdin
  const stdout = process.stdout
  const wasRaw = Boolean((stdin as { isRaw?: boolean }).isRaw)
  let renderedLines = 0

  const clearPrevious = () => {
    if (renderedLines > 0) {
      stdout.write(`\r\x1B[${renderedLines}A\x1B[J`)
      renderedLines = 0
    }
  }

  const paint = () => {
    clearPrevious()
    const lines = render()

    if (lines.length > 0) {
      stdout.write(`${lines.join('\n')}\n`)
      renderedLines = lines.length
    }
  }

  if (options.hideCursor !== false)
    stdout.write(HIDE_CURSOR)
  stdin.setRawMode!(true)
  stdin.resume()

  return await new Promise<T>((resolve, reject) => {
    let queue = Promise.resolve()
    let finished = false

    const cleanup = () => {
      stdin.off('data', handleData)

      try {
        stdin.setRawMode!(wasRaw)
      }
      catch {}
      stdin.pause()
      if (options.hideCursor !== false)
        stdout.write(SHOW_CURSOR)
    }

    const handleData = (chunk: Buffer | string) => {
      const keys = parseKeypress(chunk)

      for (const key of keys) {
        if (key.ctrl && key.name === 'c') {
          clearPrevious()
          cleanup()
          stdout.write('\n')
          process.exit(130)
        }

        queue = queue.then(async () => {
          if (finished)
            return

          const outcome = await onKey(key)

          if (outcome && outcome.done) {
            finished = true
            clearPrevious()
            cleanup()
            resolve(outcome.value)
            return
          }

          paint()
        }).catch((err) => {
          if (finished)
            return
          finished = true
          clearPrevious()
          cleanup()
          reject(err)
        })
      }
    }

    stdin.on('data', handleData)
    paint()
  })
}

async function readMaskedPasswordTTY(promptText: string, mask: string): Promise<string> {
  releaseGlobalRl()
  const stdin = process.stdin
  const stdout = process.stdout
  const wasRaw = Boolean((stdin as { isRaw?: boolean }).isRaw)

  stdout.write(promptText)
  stdin.setRawMode!(true)
  stdin.resume()

  return await new Promise<string>((resolve) => {
    let buffer = ''

    const cleanup = () => {
      stdin.off('data', onData)

      try {
        stdin.setRawMode!(wasRaw)
      }
      catch {}
      stdin.pause()
    }

    const onData = (chunk: Buffer | string) => {
      const keys = parseKeypress(chunk)

      for (const key of keys) {
        if (key.ctrl && key.name === 'c') {
          cleanup()
          stdout.write('\n')
          process.exit(130)
        }

        if (key.name === 'return') {
          cleanup()
          stdout.write('\n')
          resolve(buffer)
          return
        }

        if (key.name === 'backspace') {
          if (buffer.length > 0) {
            buffer = buffer.slice(0, -1)
            if (mask.length > 0)
              stdout.write('\b \b'.repeat(mask.length))
          }
          continue
        }

        if (!key.ctrl && key.sequence.length === 1 && key.sequence >= ' ') {
          buffer += key.sequence
          if (mask.length > 0)
            stdout.write(mask)
        }
      }
    }

    stdin.on('data', onData)
  })
}

function visibleWindow<T>(items: T[], cursor: number, maxRows: number): { start: number, end: number } {
  if (items.length <= maxRows)
    return { start: 0, end: items.length }

  const half = Math.floor(maxRows / 2)
  let start = Math.max(0, cursor - half)
  let end = start + maxRows

  if (end > items.length) {
    end = items.length
    start = Math.max(0, end - maxRows)
  }

  return { start, end }
}

// ============================================================================
// Core Prompts (100% Backward Compatible + Upgraded)
// ============================================================================

/**
 * Confirm that reports `null` when stdin ended without an answer, instead of
 * silently returning the default.
 */
async function confirmOrNull(options: ConfirmOptions | string): Promise<boolean | null> {
  const opts = typeof options === 'string' ? { message: options } : options
  const defaultValue = opts.initial ?? opts.default ?? false

  if (isMocked()) {
    const raw = nextMockResponse('confirmOrNull', opts)
    if (raw === null || raw === undefined)
      return null
    if (typeof raw === 'boolean')
      return raw

    return normalizeConfirm(String(raw), defaultValue)
  }

  const suffix = defaultValue ? ' (Y/n) ' : ' (y/N) '

  if (!promptsAreInteractive())
    return null

  const answer = await readLineOrEof(`${opts.message}${suffix}`)
  if (answer === EOF)
    return null

  return normalizeConfirm(answer, defaultValue)
}

/**
 * Simple confirm prompt
 */
async function confirm(options: ConfirmOptions | string): Promise<boolean> {
  const opts = typeof options === 'string' ? { message: options } : options
  const defaultValue = opts.initial ?? opts.default ?? false

  if (isMocked()) {
    const raw = nextMockResponse('confirm', opts)
    if (typeof raw === 'boolean')
      return raw
    if (raw === undefined || raw === null)
      return defaultValue

    return normalizeConfirm(String(raw), defaultValue)
  }

  const suffix = defaultValue ? ' (Y/n) ' : ' (y/N) '
  const answer = await readLine(`${opts.message}${suffix}`)
  return normalizeConfirm(answer, defaultValue)
}

/**
 * Text prompt with real inline validation retry loop.
 */
async function text(options: TextOptions | string): Promise<string> {
  const opts = typeof options === 'string' ? { message: options } : options
  const defaultVal = opts.initial ?? opts.default ?? ''
  const placeholder = opts.placeholder || defaultVal
  const suffix = placeholder ? ` (${placeholder}) ` : ' '

  if (isMocked()) {
    while (true) {
      const raw = nextMockResponse('text', opts)
      const trimmed = raw === undefined || raw === null ? '' : String(raw).trim()
      const value = trimmed || defaultVal
      const error = await runValidation(opts.validate, value)
      if (!error)
        return value
      if (mockQueue && mockQueue.length === 0)
        throw new Error(`Validation failed and no more mocked prompt responses remain: ${error}`)
    }
  }

  if (!promptsAreInteractive())
    return defaultVal

  while (true) {
    const answer = await readLineOrEof(`${opts.message}${suffix}`)
    const value = (answer === EOF ? '' : answer.trim()) || defaultVal
    const error = await runValidation(opts.validate, value)
    if (!error)
      return value

    printValidationError(error)
    if (answer === EOF)
      return value
  }
}

/**
 * Password prompt with masked TTY raw input and inline validation.
 */
async function password(options: PasswordOptions | string): Promise<string> {
  const opts = typeof options === 'string' ? { message: options } : options
  const mask = opts.mask ?? '*'

  if (isMocked()) {
    while (true) {
      const raw = nextMockResponse('password', opts)
      const value = raw === undefined || raw === null ? '' : String(raw).trim()
      const error = await runValidation(opts.validate, value)
      if (!error)
        return value
      if (mockQueue && mockQueue.length === 0)
        throw new Error(`Validation failed and no more mocked prompt responses remain: ${error}`)
    }
  }

  if (!promptsAreInteractive())
    return ''

  const promptLabel = opts.placeholder ? `${opts.message} ${dim(`(${opts.placeholder})`)} ` : `${opts.message} `

  while (true) {
    let rawAnswer: string | typeof EOF

    if (canUseRawTty()) {
      rawAnswer = await readMaskedPasswordTTY(promptLabel, mask)
    }
    else {
      rawAnswer = await readLineOrEof(promptLabel)
    }

    const value = rawAnswer === EOF ? '' : rawAnswer.trim()
    const error = await runValidation(opts.validate, value)
    if (!error)
      return value

    printValidationError(error)
    if (rawAnswer === EOF)
      return value
  }
}

/**
 * Select prompt with interactive arrow-key TUI in TTY and numbered readline
 * fallback in non-TTY / piped stdin.
 */
async function select<const T = string>(options: SelectOptions<T>): Promise<T> {
  const choices = resolveChoices<T>(options)
  if (choices.length === 0)
    throw new Error('select prompt: no choices available')

  const defaultIndex = options.default !== undefined
    ? Math.max(0, choices.findIndex(c => c.value === options.default))
    : Math.max(0, Math.min(choices.length - 1, options.initial ?? 0))

  if (isMocked()) {
    while (true) {
      const raw = nextMockResponse('select', options)
      const value = raw === undefined
        ? choices[defaultIndex]!.value
        : resolveMockChoiceValue(raw, choices)
      const error = await runValidation(options.validate, value)
      if (!error)
        return value
      if (mockQueue && mockQueue.length === 0)
        throw new Error(`Validation failed and no more mocked prompt responses remain: ${error}`)
    }
  }

  if (canUseRawTty()) {
    const scrollLimit = Math.max(3, options.scroll ?? 10)
    let cursor = defaultIndex
    let errorMsg: string | null = null

    const chosen = await runRawSession<Choice<T>>(
      () => {
        const lines: string[] = [
          `${cyan('?')} ${bold(options.message)} ${dim('(↑/↓ or j/k, Enter to select)')}`,
        ]
        const { start, end } = visibleWindow(choices, cursor, scrollLimit)
        if (start > 0)
          lines.push(dim(`  ↑ ${start} more above`))

        for (let i = start; i < end; i++) {
          const item = choices[i]!
          const active = i === cursor
          const pointer = active ? cyan('❯') : ' '
          const label = active ? cyan(bold(item.label)) : item.label
          const hint = item.hint || item.description ? ` ${dim(item.hint ?? item.description ?? '')}` : ''
          lines.push(`  ${pointer} ${label}${hint}`)
        }

        if (end < choices.length)
          lines.push(dim(`  ↓ ${choices.length - end} more below`))
        if (errorMsg)
          lines.push(red(`  ✗ ${errorMsg}`))
        return lines
      },
      async (key) => {
        if (key.name === 'up' || key.name === 'k') {
          cursor = (cursor - 1 + choices.length) % choices.length
          errorMsg = null
        }
        else if (key.name === 'down' || key.name === 'j') {
          cursor = (cursor + 1) % choices.length
          errorMsg = null
        }
        else if (key.name === 'home') {
          cursor = 0
          errorMsg = null
        }
        else if (key.name === 'end') {
          cursor = choices.length - 1
          errorMsg = null
        }
        else if (key.name === 'return') {
          const candidate = choices[cursor]!
          const err = await runValidation(options.validate, candidate.value)

          if (err) {
            errorMsg = err
            return { done: false }
          }

          return { done: true, value: candidate }
        }

        return { done: false }
      },
    )

    console.log(`${green('✓')} ${bold(options.message)} ${dim('›')} ${cyan(chosen.label)}`)
    return chosen.value
  }

  // Non-TTY / piped fallback
  while (true) {
    console.log(options.message)
    choices.forEach((choice, index) => {
      const marker = index === defaultIndex ? '>' : ' '
      const hint = choice.hint ? ` (${choice.hint})` : ''
      console.log(`${marker} ${index + 1}. ${choice.label}${hint}`)
    })

    const answer = await readLine('Select (number): ')
    const index = Number.parseInt(answer.trim(), 10) - 1
    const chosen = choices[index] ?? choices[defaultIndex]
    if (!chosen)
      throw new Error('select prompt: no choices available')

    const error = await runValidation(options.validate, chosen.value)
    if (!error || !promptsAreInteractive())
      return chosen.value

    printValidationError(error)
  }
}

/**
 * Multiselect prompt with interactive arrow-key + Space toggle TUI in TTY and
 * comma-separated readline fallback in non-TTY / piped stdin.
 */
async function multiselect<const T = string>(options: MultiSelectOptions<T>): Promise<T[]> {
  const choices = resolveChoices<T>(options)

  const initialSelected = new Set<number>()

  if (Array.isArray(options.initial)) {
    for (const idx of options.initial) {
      if (idx >= 0 && idx < choices.length)
        initialSelected.add(idx)
    }
  }
  else if (typeof options.initial === 'number' && options.initial >= 0 && options.initial < choices.length) {
    initialSelected.add(options.initial)
  }

  if (options.default) {
    for (const val of options.default) {
      const idx = choices.findIndex(c => c.value === val)
      if (idx >= 0)
        initialSelected.add(idx)
    }
  }

  const checkMulti = async (values: T[]): Promise<string | null> => {
    if (options.required && values.length === 0) {
      return typeof options.required === 'string'
        ? options.required
        : 'Please select at least one option.'
    }

    return runValidation(options.validate, values)
  }

  if (isMocked()) {
    while (true) {
      const raw = nextMockResponse('multiselect', options)
      const values = raw === undefined
        ? [...initialSelected].sort((a, b) => a - b).map(i => choices[i]!.value)
        : resolveMockMultiValues(raw, choices)
      const error = await checkMulti(values)
      if (!error)
        return values
      if (mockQueue && mockQueue.length === 0)
        throw new Error(`Validation failed and no more mocked prompt responses remain: ${error}`)
    }
  }

  if (canUseRawTty() && choices.length > 0) {
    const scrollLimit = Math.max(3, options.scroll ?? 10)
    let cursor = 0
    const selected = new Set<number>(initialSelected)
    let errorMsg: string | null = null

    const chosenChoices = await runRawSession<Choice<T>[]>(
      () => {
        const lines: string[] = [
          `${cyan('?')} ${bold(options.message)} ${dim('(↑/↓ or j/k, Space toggle, a all, Enter submit)')}`,
        ]
        const { start, end } = visibleWindow(choices, cursor, scrollLimit)
        if (start > 0)
          lines.push(dim(`  ↑ ${start} more above`))

        for (let i = start; i < end; i++) {
          const item = choices[i]!
          const active = i === cursor
          const checked = selected.has(i)
          const pointer = active ? cyan('❯') : ' '
          const box = checked ? green('◉') : dim('○')
          const label = active ? cyan(bold(item.label)) : item.label
          const hint = item.hint || item.description ? ` ${dim(item.hint ?? item.description ?? '')}` : ''
          lines.push(`  ${pointer} ${box} ${label}${hint}`)
        }

        if (end < choices.length)
          lines.push(dim(`  ↓ ${choices.length - end} more below`))
        if (errorMsg)
          lines.push(red(`  ✗ ${errorMsg}`))
        return lines
      },
      async (key) => {
        if (key.name === 'up' || key.name === 'k') {
          cursor = (cursor - 1 + choices.length) % choices.length
          errorMsg = null
        }
        else if (key.name === 'down' || key.name === 'j') {
          cursor = (cursor + 1) % choices.length
          errorMsg = null
        }
        else if (key.name === 'space') {
          if (selected.has(cursor))
            selected.delete(cursor)
          else
            selected.add(cursor)
          errorMsg = null
        }
        else if (key.name === 'a') {
          if (selected.size === choices.length)
            selected.clear()
          else
            choices.forEach((_, i) => selected.add(i))
          errorMsg = null
        }
        else if (key.name === 'return') {
          const ordered = [...selected].sort((a, b) => a - b).map(i => choices[i]!)
          const err = await checkMulti(ordered.map(c => c.value))

          if (err) {
            errorMsg = err
            return { done: false }
          }

          return { done: true, value: ordered }
        }

        return { done: false }
      },
    )

    const summary = chosenChoices.map(c => c.label).join(', ') || 'none'
    console.log(`${green('✓')} ${bold(options.message)} ${dim('›')} ${cyan(summary)}`)
    return chosenChoices.map(c => c.value)
  }

  // Non-TTY / piped fallback
  while (true) {
    console.log(options.message)
    console.log('(Enter numbers separated by commas)')
    choices.forEach((choice, index) => {
      console.log(`  ${index + 1}. ${choice.label}`)
    })

    const answer = await readLine('Select (e.g., 1,3,4): ')
    const indices = answer
      .split(',')
      .map(s => Number.parseInt(s.trim(), 10) - 1)
      .filter(i => Number.isInteger(i) && i >= 0 && i < choices.length)

    const values = indices.length > 0
      ? indices.map(i => choices[i]!.value)
      : [...initialSelected].sort((a, b) => a - b).map(i => choices[i]!.value)

    const error = await checkMulti(values)
    if (!error || !promptsAreInteractive())
      return values

    printValidationError(error)
  }
}

// ============================================================================
// New Laravel Prompts Widgets
// ============================================================================

/**
 * Interactive live-filtering single-select search prompt.
 */
async function search<const T = string>(options: SearchOptions<T>): Promise<T> {
  if (isMocked()) {
    while (true) {
      const raw = nextMockResponse('search', options)
      const initialChoices = normalizeChoices<T>(await options.options(typeof raw === 'string' ? raw : ''))
      const value = initialChoices.length > 0
        ? resolveMockChoiceValue(raw, initialChoices)
        : (raw as T)
      const error = await runValidation(options.validate, value)
      if (!error)
        return value
      if (mockQueue && mockQueue.length === 0)
        throw new Error(`Validation failed and no more mocked prompt responses remain: ${error}`)
    }
  }

  if (canUseRawTty()) {
    const scrollLimit = Math.max(3, options.scroll ?? 8)
    let query = ''
    let results = normalizeChoices<T>(await options.options(query))
    let cursor = 0
    let errorMsg: string | null = null

    const chosen = await runRawSession<Choice<T>>(
      () => {
        const displayQuery = query || dim(options.placeholder ?? 'Type to search...')
        const lines: string[] = [
          `${cyan('?')} ${bold(options.message)}`,
          `  ${cyan('›')} ${displayQuery}`,
        ]

        if (results.length === 0) {
          lines.push(dim('  No matching options'))
        }
        else {
          const { start, end } = visibleWindow(results, cursor, scrollLimit)

          for (let i = start; i < end; i++) {
            const item = results[i]!
            const active = i === cursor
            const pointer = active ? cyan('❯') : ' '
            lines.push(`  ${pointer} ${active ? cyan(bold(item.label)) : item.label}`)
          }
        }

        if (errorMsg)
          lines.push(red(`  ✗ ${errorMsg}`))
        return lines
      },
      async (key) => {
        if (key.name === 'up') {
          if (results.length > 0)
            cursor = (cursor - 1 + results.length) % results.length
          errorMsg = null
        }
        else if (key.name === 'down') {
          if (results.length > 0)
            cursor = (cursor + 1) % results.length
          errorMsg = null
        }
        else if (key.name === 'backspace') {
          if (query.length > 0) {
            query = query.slice(0, -1)
            results = normalizeChoices<T>(await options.options(query))
            cursor = 0
          }

          errorMsg = null
        }
        else if (key.name === 'return') {
          const candidate = results[cursor]

          if (!candidate) {
            errorMsg = 'No matching option selected.'
            return { done: false }
          }

          const err = await runValidation(options.validate, candidate.value)

          if (err) {
            errorMsg = err
            return { done: false }
          }

          return { done: true, value: candidate }
        }
        else if (!key.ctrl && key.sequence.length === 1 && key.sequence >= ' ') {
          query += key.sequence
          results = normalizeChoices<T>(await options.options(query))
          cursor = 0
          errorMsg = null
        }

        return { done: false }
      },
    )

    console.log(`${green('✓')} ${bold(options.message)} ${dim('›')} ${cyan(chosen.label)}`)
    return chosen.value
  }

  // Non-TTY fallback
  while (true) {
    const query = (await readLine(`${options.message}${options.placeholder ? ` (${options.placeholder})` : ''} `)).trim()
    const results = normalizeChoices<T>(await options.options(query))

    if (results.length === 0) {
      if (!promptsAreInteractive())
        throw new Error('search prompt: no matching choices available')

      printValidationError('No matching options found.')
      continue
    }

    const exact = results.find(c => c.label.toLowerCase() === query.toLowerCase() || String(c.value) === query)
    const chosen = exact ?? results[0]!
    const error = await runValidation(options.validate, chosen.value)
    if (!error || !promptsAreInteractive())
      return chosen.value

    printValidationError(error)
  }
}

/**
 * Interactive live-filtering multi-select search prompt.
 */
async function multisearch<const T = string>(options: MultiSearchOptions<T>): Promise<T[]> {
  const checkMulti = async (values: T[]): Promise<string | null> => {
    if (options.required && values.length === 0) {
      return typeof options.required === 'string'
        ? options.required
        : 'Please select at least one option.'
    }

    return runValidation(options.validate, values)
  }

  if (isMocked()) {
    while (true) {
      const raw = nextMockResponse('multisearch', options)
      const initialChoices = normalizeChoices<T>(await options.options(''))
      const values = initialChoices.length > 0
        ? resolveMockMultiValues(raw, initialChoices)
        : (Array.isArray(raw) ? raw as T[] : [raw as T])
      const error = await checkMulti(values)
      if (!error)
        return values
      if (mockQueue && mockQueue.length === 0)
        throw new Error(`Validation failed and no more mocked prompt responses remain: ${error}`)
    }
  }

  if (canUseRawTty()) {
    const scrollLimit = Math.max(3, options.scroll ?? 8)
    let query = ''
    let results = normalizeChoices<T>(await options.options(query))
    let cursor = 0
    const selectedMap = new Map<T, Choice<T>>()
    let errorMsg: string | null = null

    const chosenChoices = await runRawSession<Choice<T>[]>(
      () => {
        const displayQuery = query || dim(options.placeholder ?? 'Type to filter...')
        const lines: string[] = [
          `${cyan('?')} ${bold(options.message)} ${dim('(Type to filter, ↑/↓ navigate, Tab toggle, Enter submit)')}`,
          `  ${cyan('›')} ${displayQuery} ${dim(`[${selectedMap.size} selected]`)}`,
        ]

        if (results.length === 0) {
          lines.push(dim('  No matching options'))
        }
        else {
          const { start, end } = visibleWindow(results, cursor, scrollLimit)

          for (let i = start; i < end; i++) {
            const item = results[i]!
            const active = i === cursor
            const checked = selectedMap.has(item.value)
            const pointer = active ? cyan('❯') : ' '
            const box = checked ? green('◉') : dim('○')
            lines.push(`  ${pointer} ${box} ${active ? cyan(bold(item.label)) : item.label}`)
          }
        }

        if (errorMsg)
          lines.push(red(`  ✗ ${errorMsg}`))
        return lines
      },
      async (key) => {
        if (key.name === 'up') {
          if (results.length > 0)
            cursor = (cursor - 1 + results.length) % results.length
          errorMsg = null
        }
        else if (key.name === 'down') {
          if (results.length > 0)
            cursor = (cursor + 1) % results.length
          errorMsg = null
        }
        else if (key.name === 'tab' || (key.name === 'space' && query.length === 0)) {
          const candidate = results[cursor]

          if (candidate) {
            if (selectedMap.has(candidate.value))
              selectedMap.delete(candidate.value)
            else
              selectedMap.set(candidate.value, candidate)
          }

          errorMsg = null
        }
        else if (key.name === 'backspace') {
          if (query.length > 0) {
            query = query.slice(0, -1)
            results = normalizeChoices<T>(await options.options(query))
            cursor = 0
          }

          errorMsg = null
        }
        else if (key.name === 'return') {
          const chosen = [...selectedMap.values()]
          const err = await checkMulti(chosen.map(c => c.value))

          if (err) {
            errorMsg = err
            return { done: false }
          }

          return { done: true, value: chosen }
        }
        else if (!key.ctrl && key.sequence.length === 1 && key.sequence >= ' ') {
          query += key.sequence
          results = normalizeChoices<T>(await options.options(query))
          cursor = 0
          errorMsg = null
        }

        return { done: false }
      },
    )

    const summary = chosenChoices.map(c => c.label).join(', ') || 'none'
    console.log(`${green('✓')} ${bold(options.message)} ${dim('›')} ${cyan(summary)}`)
    return chosenChoices.map(c => c.value)
  }

  // Non-TTY fallback
  while (true) {
    const query = (await readLine(`${options.message} `)).trim()
    const results = normalizeChoices<T>(await options.options(query))
    const parts = query.split(',').map(s => s.trim()).filter(Boolean)
    const values: T[] = []

    for (const part of parts) {
      const match = results.find(c => c.label.toLowerCase() === part.toLowerCase() || String(c.value) === part)
      if (match)
        values.push(match.value)
    }

    const error = await checkMulti(values)
    if (!error || !promptsAreInteractive())
      return values

    printValidationError(error)
  }
}

/**
 * Typeahead text input with live autocomplete suggestions.
 */
async function suggest(options: SuggestOptions): Promise<string> {
  const defaultVal = options.default ?? options.initial ?? ''

  const resolveSuggestions = async (query: string): Promise<string[]> => {
    if (typeof options.options === 'function')
      return [...await options.options(query)]

    const q = query.trim().toLowerCase()
    if (!q)
      return [...options.options]

    return options.options.filter(item => item.toLowerCase().includes(q))
  }

  if (isMocked()) {
    while (true) {
      const raw = nextMockResponse('suggest', options)
      const trimmed = raw === undefined || raw === null ? '' : String(raw).trim()
      const value = trimmed || defaultVal
      const error = await runValidation(options.validate, value)
      if (!error)
        return value
      if (mockQueue && mockQueue.length === 0)
        throw new Error(`Validation failed and no more mocked prompt responses remain: ${error}`)
    }
  }

  if (canUseRawTty()) {
    const scrollLimit = Math.max(3, options.scroll ?? 6)
    let value = defaultVal
    let suggestions = await resolveSuggestions(value)
    let cursor = -1
    let errorMsg: string | null = null

    const finalValue = await runRawSession<string>(
      () => {
        const display = value || dim(options.placeholder ?? 'Type or use ↑/↓ for suggestions...')
        const lines: string[] = [
          `${cyan('?')} ${bold(options.message)} ${dim('(Tab to complete, Enter to submit)')}`,
          `  ${cyan('›')} ${display}`,
        ]

        if (suggestions.length > 0) {
          const effectiveCursor = Math.max(0, cursor)
          const { start, end } = visibleWindow(suggestions, effectiveCursor, scrollLimit)

          for (let i = start; i < end; i++) {
            const active = i === cursor
            const pointer = active ? cyan('❯') : ' '
            lines.push(`  ${pointer} ${active ? cyan(bold(suggestions[i]!)) : dim(suggestions[i]!)}`)
          }
        }

        if (errorMsg)
          lines.push(red(`  ✗ ${errorMsg}`))
        return lines
      },
      async (key) => {
        if (key.name === 'up') {
          if (suggestions.length > 0)
            cursor = cursor <= 0 ? suggestions.length - 1 : cursor - 1
          errorMsg = null
        }
        else if (key.name === 'down') {
          if (suggestions.length > 0)
            cursor = cursor < 0 || cursor >= suggestions.length - 1 ? 0 : cursor + 1
          errorMsg = null
        }
        else if (key.name === 'tab') {
          const picked = cursor >= 0 ? suggestions[cursor] : suggestions[0]

          if (picked !== undefined) {
            value = picked
            suggestions = await resolveSuggestions(value)
            cursor = -1
          }

          errorMsg = null
        }
        else if (key.name === 'backspace') {
          if (value.length > 0) {
            value = value.slice(0, -1)
            suggestions = await resolveSuggestions(value)
            cursor = -1
          }

          errorMsg = null
        }
        else if (key.name === 'return') {
          const submitted = (cursor >= 0 && suggestions[cursor] !== undefined ? suggestions[cursor]! : value).trim() || defaultVal
          const err = await runValidation(options.validate, submitted)

          if (err) {
            errorMsg = err
            return { done: false }
          }

          return { done: true, value: submitted }
        }
        else if (!key.ctrl && key.sequence.length === 1 && key.sequence >= ' ') {
          value += key.sequence
          suggestions = await resolveSuggestions(value)
          cursor = -1
          errorMsg = null
        }

        return { done: false }
      },
    )

    console.log(`${green('✓')} ${bold(options.message)} ${dim('›')} ${cyan(finalValue)}`)
    return finalValue
  }

  // Non-TTY fallback
  while (true) {
    const hint = options.placeholder || defaultVal
    const answer = await readLine(`${options.message}${hint ? ` (${hint})` : ''} `)
    const value = answer.trim() || defaultVal
    const error = await runValidation(options.validate, value)
    if (!error || !promptsAreInteractive())
      return value

    printValidationError(error)
  }
}

/**
 * Multi-line text input widget with validation.
 */
async function textarea(options: TextareaOptions | string): Promise<string> {
  const opts = typeof options === 'string' ? { message: options } : options
  const defaultVal = opts.default ?? opts.initial ?? ''
  const rows = Math.max(2, opts.rows ?? 5)

  if (isMocked()) {
    while (true) {
      const raw = nextMockResponse('textarea', opts)
      const value = raw === undefined || raw === null ? defaultVal : String(raw)
      const error = await runValidation(opts.validate, value)
      if (!error)
        return value
      if (mockQueue && mockQueue.length === 0)
        throw new Error(`Validation failed and no more mocked prompt responses remain: ${error}`)
    }
  }

  if (!promptsAreInteractive())
    return defaultVal

  if (canUseRawTty()) {
    const linesBuf: string[] = defaultVal ? defaultVal.split('\n') : ['']
    let errorMsg: string | null = null

    const submitted = await runRawSession<string>(
      () => {
        const output: string[] = [
          `${cyan('?')} ${bold(opts.message)} ${dim('(Enter for newline, Ctrl+D or Ctrl+S to submit)')}`,
        ]
        const displayRows = Math.max(rows, linesBuf.length)

        for (let i = 0; i < displayRows; i++) {
          const line = linesBuf[i]

          if (i === 0 && linesBuf.length === 1 && line === '' && opts.placeholder) {
            output.push(`  ${dim('│')} ${dim(opts.placeholder)}`)
          }
          else {
            output.push(`  ${dim('│')} ${line ?? ''}`)
          }
        }

        if (errorMsg)
          output.push(red(`  ✗ ${errorMsg}`))
        return output
      },
      async (key) => {
        if ((key.ctrl && key.name === 'd') || (key.ctrl && key.name === 's')) {
          const value = linesBuf.join('\n')
          const err = await runValidation(opts.validate, value)

          if (err) {
            errorMsg = err
            return { done: false }
          }

          return { done: true, value }
        }

        if (key.name === 'return') {
          linesBuf.push('')
          errorMsg = null
          return { done: false }
        }

        if (key.name === 'backspace') {
          const last = linesBuf[linesBuf.length - 1] ?? ''

          if (last.length > 0) {
            linesBuf[linesBuf.length - 1] = last.slice(0, -1)
          }
          else if (linesBuf.length > 1) {
            linesBuf.pop()
          }

          errorMsg = null
          return { done: false }
        }

        if (!key.ctrl && key.sequence.length === 1 && key.sequence >= ' ') {
          linesBuf[linesBuf.length - 1] = `${linesBuf[linesBuf.length - 1] ?? ''}${key.sequence}`
          errorMsg = null
        }

        return { done: false }
      },
      { hideCursor: false },
    )

    const lineCount = submitted ? submitted.split('\n').length : 0
    console.log(`${green('✓')} ${bold(opts.message)} ${dim(`(${lineCount} line${lineCount === 1 ? '' : 's'})`)}`)
    return submitted
  }

  // Non-TTY fallback: read lines until empty line or EOF
  while (true) {
    console.log(`${opts.message} ${dim('(end with an empty line)')}`)
    const collected: string[] = []
    let hitEof = false

    while (true) {
      const line = await readLineOrEof('> ')

      if (line === EOF) {
        hitEof = true
        break
      }

      if (line === '' && collected.length > 0)
        break

      collected.push(line)
    }

    const value = collected.length > 0 ? collected.join('\n') : defaultVal
    const error = await runValidation(opts.validate, value)
    if (!error || hitEof)
      return value

    printValidationError(error)
  }
}

/**
 * Pause execution until the user presses ENTER (no-op in non-interactive mode).
 */
async function pause(message = 'Press ENTER to continue...'): Promise<void> {
  if (isMocked()) {
    if (mockQueue && mockQueue.length > 0)
      nextMockResponse('pause', { message })
    return
  }

  if (!promptsAreInteractive())
    return

  await readLineOrEof(`${yellow('⏸')} ${message} `)
}

// ============================================================================
// Multi-Step Fluent Form Builder (with conditionals & step rollback)
// ============================================================================

interface InternalFormStep {
  key?: string
  when?: (responses: Record<string, unknown>) => boolean | Promise<boolean>
  ignoreWhenReverting?: boolean
  run: (responses: Record<string, unknown>, control: FormStepControl) => Promise<unknown>
}

export class FormBuilder<T extends Record<string, unknown> = Record<never, never>> {
  private readonly steps: InternalFormStep[] = []

  private resolveStepKey(explicitKey: string | undefined, options: unknown): string | undefined {
    if (explicitKey !== undefined)
      return explicitKey
    if (options && typeof options === 'object' && 'name' in options && typeof (options as { name?: unknown }).name === 'string')
      return (options as { name: string }).name

    return undefined
  }

  private resolveOptions<Opts>(input: FormStepValue<Opts, T>, responses: Record<string, unknown>): Opts {
    return typeof input === 'function' ? (input as (r: T) => Opts)(responses as T) : input
  }

  text<K extends string = never>(
    options: FormStepValue<TextOptions | string, T>,
    key?: K,
    stepOptions?: FormStepOptions<T>,
  ): FormBuilder<T & Record<K, string>> {
    this.steps.push({
      key: this.resolveStepKey(key, options),
      when: stepOptions?.when as InternalFormStep['when'],
      ignoreWhenReverting: stepOptions?.ignoreWhenReverting,
      run: async responses => text(this.resolveOptions(options, responses)),
    })
    return this as unknown as FormBuilder<T & Record<K, string>>
  }

  password<K extends string = never>(
    options: FormStepValue<PasswordOptions | string, T>,
    key?: K,
    stepOptions?: FormStepOptions<T>,
  ): FormBuilder<T & Record<K, string>> {
    this.steps.push({
      key: this.resolveStepKey(key, options),
      when: stepOptions?.when as InternalFormStep['when'],
      ignoreWhenReverting: stepOptions?.ignoreWhenReverting,
      run: async responses => password(this.resolveOptions(options, responses)),
    })
    return this as unknown as FormBuilder<T & Record<K, string>>
  }

  confirm<K extends string = never>(
    options: FormStepValue<ConfirmOptions | string, T>,
    key?: K,
    stepOptions?: FormStepOptions<T>,
  ): FormBuilder<T & Record<K, boolean>> {
    this.steps.push({
      key: this.resolveStepKey(key, options),
      when: stepOptions?.when as InternalFormStep['when'],
      ignoreWhenReverting: stepOptions?.ignoreWhenReverting,
      run: async responses => confirm(this.resolveOptions(options, responses)),
    })
    return this as unknown as FormBuilder<T & Record<K, boolean>>
  }

  select<const V = string, K extends string = never>(
    options: FormStepValue<SelectOptions<V>, T>,
    key?: K,
    stepOptions?: FormStepOptions<T>,
  ): FormBuilder<T & Record<K, V>> {
    this.steps.push({
      key: this.resolveStepKey(key, options),
      when: stepOptions?.when as InternalFormStep['when'],
      ignoreWhenReverting: stepOptions?.ignoreWhenReverting,
      run: async responses => select(this.resolveOptions(options, responses)),
    })
    return this as unknown as FormBuilder<T & Record<K, V>>
  }

  multiselect<const V = string, K extends string = never>(
    options: FormStepValue<MultiSelectOptions<V>, T>,
    key?: K,
    stepOptions?: FormStepOptions<T>,
  ): FormBuilder<T & Record<K, V[]>> {
    this.steps.push({
      key: this.resolveStepKey(key, options),
      when: stepOptions?.when as InternalFormStep['when'],
      ignoreWhenReverting: stepOptions?.ignoreWhenReverting,
      run: async responses => multiselect(this.resolveOptions(options, responses)),
    })
    return this as unknown as FormBuilder<T & Record<K, V[]>>
  }

  search<const V = string, K extends string = never>(
    options: FormStepValue<SearchOptions<V>, T>,
    key?: K,
    stepOptions?: FormStepOptions<T>,
  ): FormBuilder<T & Record<K, V>> {
    this.steps.push({
      key: this.resolveStepKey(key, options),
      when: stepOptions?.when as InternalFormStep['when'],
      ignoreWhenReverting: stepOptions?.ignoreWhenReverting,
      run: async responses => search(this.resolveOptions(options, responses)),
    })
    return this as unknown as FormBuilder<T & Record<K, V>>
  }

  multisearch<const V = string, K extends string = never>(
    options: FormStepValue<MultiSearchOptions<V>, T>,
    key?: K,
    stepOptions?: FormStepOptions<T>,
  ): FormBuilder<T & Record<K, V[]>> {
    this.steps.push({
      key: this.resolveStepKey(key, options),
      when: stepOptions?.when as InternalFormStep['when'],
      ignoreWhenReverting: stepOptions?.ignoreWhenReverting,
      run: async responses => multisearch(this.resolveOptions(options, responses)),
    })
    return this as unknown as FormBuilder<T & Record<K, V[]>>
  }

  suggest<K extends string = never>(
    options: FormStepValue<SuggestOptions, T>,
    key?: K,
    stepOptions?: FormStepOptions<T>,
  ): FormBuilder<T & Record<K, string>> {
    this.steps.push({
      key: this.resolveStepKey(key, options),
      when: stepOptions?.when as InternalFormStep['when'],
      ignoreWhenReverting: stepOptions?.ignoreWhenReverting,
      run: async responses => suggest(this.resolveOptions(options, responses)),
    })
    return this as unknown as FormBuilder<T & Record<K, string>>
  }

  textarea<K extends string = never>(
    options: FormStepValue<TextareaOptions | string, T>,
    key?: K,
    stepOptions?: FormStepOptions<T>,
  ): FormBuilder<T & Record<K, string>> {
    this.steps.push({
      key: this.resolveStepKey(key, options),
      when: stepOptions?.when as InternalFormStep['when'],
      ignoreWhenReverting: stepOptions?.ignoreWhenReverting,
      run: async responses => textarea(this.resolveOptions(options, responses)),
    })
    return this as unknown as FormBuilder<T & Record<K, string>>
  }

  pause(
    message?: FormStepValue<string | undefined, T>,
    stepOptions?: FormStepOptions<T>,
  ): FormBuilder<T> {
    this.steps.push({
      when: stepOptions?.when as InternalFormStep['when'],
      ignoreWhenReverting: stepOptions?.ignoreWhenReverting ?? true,
      run: async responses => pause(this.resolveOptions(message, responses)),
    })
    return this
  }

  add<R = unknown, K extends string = never>(
    stepFn: (responses: T, control: FormStepControl) => Promise<R> | R,
    key?: K,
    stepOptions?: FormStepOptions<T>,
  ): FormBuilder<T & Record<K, Exclude<R, typeof FORM_BACK>>> {
    this.steps.push({
      key,
      when: stepOptions?.when as InternalFormStep['when'],
      ignoreWhenReverting: stepOptions?.ignoreWhenReverting,
      run: async (responses, control) => stepFn(responses as T, control),
    })
    return this as unknown as FormBuilder<T & Record<K, Exclude<R, typeof FORM_BACK>>>
  }

  addIf<R = unknown, K extends string = never>(
    condition: boolean | ((responses: T) => boolean | Promise<boolean>),
    stepFn: (responses: T, control: FormStepControl) => Promise<R> | R,
    key?: K,
    stepOptions?: Omit<FormStepOptions<T>, 'when'>,
  ): FormBuilder<T & Partial<Record<K, Exclude<R, typeof FORM_BACK>>>> {
    const when = typeof condition === 'function' ? condition : () => condition
    return this.add(stepFn, key, { ...stepOptions, when }) as unknown as FormBuilder<T & Partial<Record<K, Exclude<R, typeof FORM_BACK>>>>
  }

  /**
   * Execute all steps in order, skipping false conditionals and supporting
   * step rollback via `control.back(n)` or returning `FORM_BACK`.
   */
  async submit(): Promise<T> {
    const responses: Record<string, unknown> = {}
    const executedIndices: number[] = []
    let index = 0

    while (index < this.steps.length) {
      const step = this.steps[index]!

      if (step.when) {
        const shouldRun = await step.when(responses)

        if (!shouldRun) {
          if (step.key !== undefined)
            delete responses[step.key]
          index += 1
          continue
        }
      }

      let requestedBackSteps: number | null = null
      const control: FormStepControl = {
        back(steps = 1) {
          requestedBackSteps = Math.max(1, Math.floor(steps))
          return FORM_BACK
        },
      }

      const result = await step.run(responses, control)

      if (result === FORM_BACK || requestedBackSteps !== null) {
        const stepsBack = requestedBackSteps ?? 1
        if (step.key !== undefined)
          delete responses[step.key]

        let targetIndex = 0
        let remaining = stepsBack

        while (executedIndices.length > 0 && remaining > 0) {
          const prevIdx = executedIndices.pop()!
          const prevStep = this.steps[prevIdx]!
          if (prevStep.key !== undefined)
            delete responses[prevStep.key]

          if (!prevStep.ignoreWhenReverting) {
            targetIndex = prevIdx
            remaining -= 1
          }
        }

        index = targetIndex
        continue
      }

      if (step.key !== undefined)
        responses[step.key] = result
      executedIndices.push(index)
      index += 1
    }

    return responses as T
  }
}

/**
 * Create a multi-step fluent prompt form builder supporting conditionals and
 * step rollback.
 */
export function form<T extends Record<string, unknown> = Record<never, never>>(): FormBuilder<T> {
  return new FormBuilder<T>()
}

// ============================================================================
// Exports
// ============================================================================

export interface PromptsNamespace {
  text: typeof text
  confirm: typeof confirm
  confirmOrNull: typeof confirmOrNull
  select: typeof select
  multiselect: typeof multiselect
  password: typeof password
  search: typeof search
  multisearch: typeof multisearch
  suggest: typeof suggest
  textarea: typeof textarea
  progress: typeof progress
  table: typeof table
  formatTable: typeof formatTable
  pause: typeof pause
  form: typeof form
  mockPrompts: typeof mockPrompts
  restorePrompts: typeof restorePrompts
}

export const prompts: PromptsNamespace = {
  text,
  confirm,
  confirmOrNull,
  select,
  multiselect,
  password,
  search,
  multisearch,
  suggest,
  textarea,
  progress,
  table,
  formatTable,
  pause,
  form,
  mockPrompts,
  restorePrompts,
}

export {
  confirm,
  confirmOrNull,
  formatTable,
  multiselect,
  password,
  pause,
  progress,
  search,
  multisearch,
  select,
  suggest,
  table,
  text,
  textarea,
}

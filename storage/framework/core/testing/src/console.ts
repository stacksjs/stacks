import process from 'node:process'
import { spawnOwnedProcess } from '@stacksjs/cli/owned-process'

/**
 * Running and testing buddy / console commands (stacksjs/stacks#2581).
 *
 * Supports both real child-process execution (`command()`, `pendingCommand()`)
 * and an in-process interactive runner (`testCommand(fn)`) with Laravel-style
 * fluent expectations for prompts, confirmations, choices, tables, output, and
 * exit codes.
 */

export type TableCell = string | number | boolean | null | undefined

/** What a finished command produced. */
export interface CommandResult {
  exitCode: number
  /** stdout and stderr interleaved, which is what a person reading a terminal sees. */
  output: string
  stdout: string
  stderr: string
  /** Whether {@link PendingCommand.withTimeout} cut it short. */
  timedOut: boolean
}

/** Interactive I/O surface handed to an in-process {@link testCommand} handler. */
export interface CommandIO {
  ask: (question: string) => Promise<string>
  confirm: (question: string, defaultValue?: boolean) => Promise<boolean>
  choice: (question: string, choices: readonly string[], defaultChoice?: string) => Promise<string>
  line: (text?: string) => void
  info: (text: string) => void
  warn: (text: string) => void
  error: (text: string) => void
  write: (text: string) => void
  table: (headers: readonly string[], rows: readonly (readonly TableCell[])[]) => void
}

export type CommandHandler = (io: CommandIO) => number | void | Promise<number | void>

/** A command that has not run yet. Awaiting it (or calling `.run()`) runs it and verifies expectations. */
export interface CommandBuilder extends PromiseLike<CommandResult> {
  /** Lines fed to the command's stdin, one per prompt. */
  withInput: (lines: readonly string[]) => CommandBuilder
  /** Environment added to (not replacing) the parent's. */
  withEnv: (env: Record<string, string>) => CommandBuilder
  /** Working directory. Defaults to the project root. */
  withCwd: (cwd: string) => CommandBuilder
  /** Give up after this many milliseconds. Defaults to 60s. */
  withTimeout: (ms: number) => CommandBuilder
  /** Override the executable prefix (defaults to `['./buddy']`). */
  withExecutable: (executable: string | readonly string[]) => CommandBuilder
  /** Expect an interactive question prompt and supply `answer`. */
  expectsQuestion: (question: string, answer: string) => CommandBuilder
  /** Expect a yes/no confirmation prompt and supply `answer`. */
  expectsConfirmation: (question: string, answer: 'yes' | 'no' | boolean) => CommandBuilder
  /** Expect a choice prompt, supply `answer`, and optionally assert available `choices`. */
  expectsChoice: (question: string, answer: string, choices?: readonly string[]) => CommandBuilder
  /** Expect an exact output line matching `text`. */
  expectsOutput: (text: string) => CommandBuilder
  /** Expect the output to contain `text` as a substring. */
  expectsOutputToContain: (text: string) => CommandBuilder
  /** Assert that no exact output line matches `text`. */
  doesntExpectOutput: (text: string) => CommandBuilder
  /** Assert that the output does not contain `text`. */
  doesntExpectOutputToContain: (text: string) => CommandBuilder
  /** Expect a rendered table containing `headers` and `rows` in order. */
  expectsTable: (headers: readonly string[], rows: readonly (readonly TableCell[])[]) => CommandBuilder
  /** Assert the exact numeric exit code. */
  assertExitCode: (code: number) => CommandBuilder
  /** Assert the command succeeded (`exitCode === 0`). */
  assertSuccessful: () => CommandBuilder
  /** Assert the command failed (`exitCode !== 0`). */
  assertFailed: () => CommandBuilder
  /** Execute the command and run all queued assertions. */
  run: () => Promise<CommandResult>
}

interface ExpectedPrompt {
  kind: 'question' | 'confirmation' | 'choice'
  question: string
  answer: string
  boolAnswer?: boolean
  choices?: readonly string[]
}

interface ExpectedTable {
  headers: readonly string[]
  rows: readonly (readonly string[])[]
}

interface RecordedTable {
  headers: string[]
  rows: string[][]
}

type ExitExpectation =
  | { kind: 'exact', code: number }
  | { kind: 'successful' }
  | { kind: 'failed' }

const DEFAULT_TIMEOUT_MS = 60_000

// eslint-disable-next-line no-control-regex
const ANSI_PATTERN = /\u001B\[[0-9;]*m/g

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '')
}

function normalizeLines(text: string): string[] {
  return stripAnsi(text)
    .replaceAll('\r\n', '\n')
    .split('\n')
    .map(line => line.replace(/\r$/, ''))
}

function formatAsciiTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const colWidths = headers.map((header, idx) => {
    let max = header.length

    for (const row of rows) {
      const cell = row[idx] ?? ''
      if (cell.length > max)
        max = cell.length
    }

    return max
  })

  const renderRow = (cells: readonly string[]): string =>
    `| ${colWidths.map((w, idx) => (cells[idx] ?? '').padEnd(w)).join(' | ')} |`
  const divider = `+-${colWidths.map(w => '-'.repeat(w)).join('-+-')}-+`

  const lines = [divider, renderRow(headers), divider]
  for (const row of rows)
    lines.push(renderRow(row))
  lines.push(divider)
  return lines.join('\n')
}

function normalizeConfirmation(answer: 'yes' | 'no' | boolean): { text: string, bool: boolean } {
  if (typeof answer === 'boolean')
    return { text: answer ? 'yes' : 'no', bool: answer }

  const lowered = answer.trim().toLowerCase()
  return { text: lowered === 'yes' ? 'yes' : 'no', bool: lowered === 'yes' }
}

/**
 * Split a command string the way a shell would, honouring quotes.
 *
 * `command('make:model Post --migration')` is the documented form, so the
 * string has to become argv somewhere. Quoted arguments matter as soon as
 * anything takes a message: `command('commit -m "two words"')` is otherwise
 * three arguments and a broken test.
 */
export function splitCommand(input: string): string[] {
  const args: string[] = []
  let current = ''
  let quote: '"' | '\'' | null = null
  let escaped = false
  let started = false

  for (const char of input) {
    if (escaped) {
      current += char
      escaped = false
      continue
    }

    if (char === '\\') {
      escaped = true
      started = true
      continue
    }

    if (quote) {
      if (char === quote)
        quote = null
      else
        current += char
      continue
    }

    if (char === '"' || char === '\'') {
      quote = char
      started = true
      continue
    }

    if (/\s/.test(char)) {
      if (started) {
        args.push(current)
        current = ''
        started = false
      }
      continue
    }

    current += char
    started = true
  }

  if (quote)
    throw new Error(`Unterminated ${quote} in command: ${input}`)

  if (started)
    args.push(current)

  return args
}

/**
 * Fluent builder for running a console command (either as a child process or
 * in-process via {@link testCommand}) and asserting prompts, output, tables,
 * and exit code.
 */
export class PendingCommand implements CommandBuilder {
  private readonly mode: 'subprocess' | 'in-process'
  private readonly args: string[]
  private readonly handler?: CommandHandler
  private executable: string[] = ['./buddy']
  private extraInputLines: string[] | null = null
  private env: Record<string, string> = {}
  private cwd: string = process.cwd()
  private timeoutMs: number = DEFAULT_TIMEOUT_MS

  private readonly expectedPrompts: ExpectedPrompt[] = []
  private readonly expectedExactOutputs: string[] = []
  private readonly expectedSubstrings: string[] = []
  private readonly unexpectedExactOutputs: string[] = []
  private readonly unexpectedSubstrings: string[] = []
  private readonly expectedTables: ExpectedTable[] = []
  private readonly exitExpectations: ExitExpectation[] = []

  constructor(source: string | readonly string[] | CommandHandler) {
    if (typeof source === 'function') {
      this.mode = 'in-process'
      this.args = []
      this.handler = source
    }
    else {
      this.mode = 'subprocess'
      this.args = typeof source === 'string' ? splitCommand(source) : [...source]
    }
  }

  withInput(lines: readonly string[]): this {
    this.extraInputLines = [...lines]
    return this
  }

  withEnv(next: Record<string, string>): this {
    this.env = { ...this.env, ...next }
    return this
  }

  withCwd(next: string): this {
    this.cwd = next
    return this
  }

  withTimeout(ms: number): this {
    if (!Number.isFinite(ms) || ms <= 0)
      throw new TypeError(`withTimeout expects a positive number of milliseconds, got ${ms}`)

    this.timeoutMs = ms
    return this
  }

  withExecutable(executable: string | readonly string[]): this {
    this.executable = typeof executable === 'string' ? [executable] : [...executable]
    return this
  }

  expectsQuestion(question: string, answer: string): this {
    this.expectedPrompts.push({ kind: 'question', question, answer })
    return this
  }

  expectsConfirmation(question: string, answer: 'yes' | 'no' | boolean): this {
    const normalized = normalizeConfirmation(answer)
    this.expectedPrompts.push({
      kind: 'confirmation',
      question,
      answer: normalized.text,
      boolAnswer: normalized.bool,
    })
    return this
  }

  expectsChoice(question: string, answer: string, choices?: readonly string[]): this {
    this.expectedPrompts.push({
      kind: 'choice',
      question,
      answer,
      choices: choices ? [...choices] : undefined,
    })
    return this
  }

  expectsOutput(text: string): this {
    this.expectedExactOutputs.push(text)
    return this
  }

  expectsOutputToContain(text: string): this {
    this.expectedSubstrings.push(text)
    return this
  }

  doesntExpectOutput(text: string): this {
    this.unexpectedExactOutputs.push(text)
    return this
  }

  doesntExpectOutputToContain(text: string): this {
    this.unexpectedSubstrings.push(text)
    return this
  }

  expectsTable(headers: readonly string[], rows: readonly (readonly TableCell[])[]): this {
    this.expectedTables.push({
      headers: headers.map(String),
      rows: rows.map(row => row.map(cell => (cell === null || cell === undefined ? '' : String(cell)))),
    })
    return this
  }

  assertExitCode(code: number): this {
    this.exitExpectations.push({ kind: 'exact', code })
    return this
  }

  assertSuccessful(): this {
    this.exitExpectations.push({ kind: 'successful' })
    return this
  }

  assertFailed(): this {
    this.exitExpectations.push({ kind: 'failed' })
    return this
  }

  private async runSubprocess(): Promise<{ result: CommandResult, recordedTables: RecordedTable[] }> {
    if (this.args.length === 0)
      throw new Error('command() needs something to run')

    const stdinLines: string[] = []
    for (const prompt of this.expectedPrompts)
      stdinLines.push(prompt.answer)
    if (this.extraInputLines)
      stdinLines.push(...this.extraInputLines)

    const stdin = stdinLines.length > 0
      ? new Blob([stdinLines.map(line => `${line}\n`).join('')])
      : 'ignore'

    const proc = spawnOwnedProcess([...this.executable, ...this.args], {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      stdin,
      stdout: 'pipe',
      stderr: 'pipe',
      stopGraceMs: 250,
    })

    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      void proc.stop()
    }, this.timeoutMs)

    try {
      const [stdout, stderr, exit] = await Promise.all([
        proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(''),
        proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(''),
        proc.exited,
      ])
      const exitCode = exit.code

      const result: CommandResult = { exitCode, stdout, stderr, output: stdout + stderr, timedOut }

      // Verify expected prompt questions (and choices) appeared in output
      const cleanOutput = stripAnsi(result.output)
      let cursor = 0

      for (const prompt of this.expectedPrompts) {
        const idx = cleanOutput.indexOf(prompt.question, cursor)
        if (idx === -1) {
          throw new Error(
            `Expected command to ask ${prompt.kind} ${JSON.stringify(prompt.question)}, but it did not appear in output.\nOutput:\n${cleanOutput}`,
          )
        }

        cursor = idx + prompt.question.length

        if (prompt.choices) {
          for (const option of prompt.choices) {
            if (!cleanOutput.includes(option)) {
              throw new Error(
                `Expected choice option ${JSON.stringify(option)} for prompt ${JSON.stringify(prompt.question)}, but it was not found in output.`,
              )
            }
          }
        }
      }

      return { result, recordedTables: [] }
    }
    finally {
      clearTimeout(timer)
      await proc.stop().catch(() => {})
    }
  }

  private async runInProcess(): Promise<{ result: CommandResult, recordedTables: RecordedTable[] }> {
    const stdoutChunks: string[] = []
    const stderrChunks: string[] = []
    const allChunks: string[] = []
    const recordedTables: RecordedTable[] = []
    const promptQueue = [...this.expectedPrompts]
    const fallbackInput = [...(this.extraInputLines ?? [])]

    const emitStdout = (text: string): void => {
      stdoutChunks.push(text)
      allChunks.push(text)
    }
    const emitStderr = (text: string): void => {
      stderrChunks.push(text)
      allChunks.push(text)
    }

    const consumePrompt = (kind: ExpectedPrompt['kind'], question: string): ExpectedPrompt | null => {
      const next = promptQueue.shift()
      if (!next)
        return null

      if (next.kind !== kind) {
        throw new Error(
          `Expected a ${next.kind} prompt (${JSON.stringify(next.question)}), but command asked ${kind} (${JSON.stringify(question)}).`,
        )
      }

      if (next.question !== question && !question.includes(next.question)) {
        throw new Error(
          `Expected ${kind} prompt ${JSON.stringify(next.question)}, but received ${JSON.stringify(question)}.`,
        )
      }

      return next
    }

    const io: CommandIO = {
      async ask(question) {
        emitStdout(`${question}\n`)
        const expected = consumePrompt('question', question)
        if (expected)
          return expected.answer
        if (fallbackInput.length > 0)
          return fallbackInput.shift()!

        throw new Error(`Command asked unexpected question: ${JSON.stringify(question)}`)
      },

      async confirm(question, defaultValue = false) {
        emitStdout(`${question}\n`)
        const expected = consumePrompt('confirmation', question)
        if (expected)
          return expected.boolAnswer ?? defaultValue

        if (fallbackInput.length > 0) {
          const raw = fallbackInput.shift()!.trim().toLowerCase()
          return raw === 'y' || raw === 'yes' || raw === 'true' || raw === '1'
        }

        throw new Error(`Command asked unexpected confirmation: ${JSON.stringify(question)}`)
      },

      async choice(question, choices, defaultChoice) {
        emitStdout(`${question}\n${choices.map((c, idx) => `  [${idx}] ${c}`).join('\n')}\n`)
        const expected = consumePrompt('choice', question)

        if (expected) {
          if (expected.choices) {
            const actual = [...choices]
            const want = [...expected.choices]
            if (actual.length !== want.length || actual.some((val, i) => val !== want[i])) {
              throw new Error(
                `Expected choices ${JSON.stringify(want)} for ${JSON.stringify(question)}, got ${JSON.stringify(actual)}.`,
              )
            }
          }

          if (!choices.includes(expected.answer)) {
            throw new Error(
              `Answer ${JSON.stringify(expected.answer)} is not among choices ${JSON.stringify(choices)} for ${JSON.stringify(question)}.`,
            )
          }

          return expected.answer
        }

        if (fallbackInput.length > 0)
          return fallbackInput.shift()!
        if (defaultChoice !== undefined)
          return defaultChoice

        throw new Error(`Command asked unexpected choice prompt: ${JSON.stringify(question)}`)
      },

      line(text = '') {
        emitStdout(`${text}\n`)
      },
      info(text) {
        emitStdout(`${text}\n`)
      },
      warn(text) {
        emitStderr(`${text}\n`)
      },
      error(text) {
        emitStderr(`${text}\n`)
      },
      write(text) {
        emitStdout(text)
      },
      table(headers, rows) {
        const strHeaders = headers.map(String)
        const strRows = rows.map(row => row.map(cell => (cell === null || cell === undefined ? '' : String(cell))))
        recordedTables.push({ headers: strHeaders, rows: strRows })
        emitStdout(`${formatAsciiTable(strHeaders, strRows)}\n`)
      },
    }

    const rawExit = await this.handler!(io)
    const exitCode = typeof rawExit === 'number' ? rawExit : 0

    if (promptQueue.length > 0) {
      const remaining = promptQueue.map(p => `${p.kind}(${JSON.stringify(p.question)})`).join(', ')
      throw new Error(`Command finished without asking expected prompt(s): ${remaining}.`)
    }

    const stdout = stdoutChunks.join('')
    const stderr = stderrChunks.join('')
    return {
      result: { exitCode, stdout, stderr, output: allChunks.join(''), timedOut: false },
      recordedTables,
    }
  }

  private verifyAssertions(result: CommandResult, recordedTables: RecordedTable[]): void {
    const cleanOutput = stripAnsi(result.output)
    const lines = normalizeLines(result.output)

    for (const expectedLine of this.expectedExactOutputs) {
      const found = lines.some(line => line === expectedLine || line.trim() === expectedLine.trim())
      if (!found) {
        throw new Error(
          `Expected output line ${JSON.stringify(expectedLine)}, but it was not printed.\nOutput:\n${cleanOutput}`,
        )
      }
    }

    for (const substring of this.expectedSubstrings) {
      if (!cleanOutput.includes(substring)) {
        throw new Error(
          `Expected output to contain ${JSON.stringify(substring)}, but it did not.\nOutput:\n${cleanOutput}`,
        )
      }
    }

    for (const forbiddenLine of this.unexpectedExactOutputs) {
      const found = lines.some(line => line === forbiddenLine || line.trim() === forbiddenLine.trim())
      if (found) {
        throw new Error(
          `Did not expect output line ${JSON.stringify(forbiddenLine)}, but it was printed.`,
        )
      }
    }

    for (const forbiddenSubstring of this.unexpectedSubstrings) {
      if (cleanOutput.includes(forbiddenSubstring)) {
        throw new Error(
          `Did not expect output to contain ${JSON.stringify(forbiddenSubstring)}, but it did.`,
        )
      }
    }

    for (const table of this.expectedTables) {
      this.verifyTable(table, cleanOutput, recordedTables)
    }

    for (const exitExp of this.exitExpectations) {
      if (exitExp.kind === 'exact' && result.exitCode !== exitExp.code) {
        throw new Error(
          `Expected command to exit with code ${exitExp.code}, got ${result.exitCode}.\nOutput:\n${cleanOutput}`,
        )
      }

      if (exitExp.kind === 'successful' && result.exitCode !== 0) {
        throw new Error(
          `Expected command to succeed (exit code 0), got ${result.exitCode}.\nOutput:\n${cleanOutput}`,
        )
      }

      if (exitExp.kind === 'failed' && result.exitCode === 0) {
        throw new Error(
          `Expected command to fail (non-zero exit code), but it exited with 0.\nOutput:\n${cleanOutput}`,
        )
      }
    }
  }

  private verifyTable(expected: ExpectedTable, cleanOutput: string, recordedTables: RecordedTable[]): void {
    // First check structured tables captured via `io.table(...)`
    if (recordedTables.length > 0) {
      const structuredMatch = recordedTables.some((tbl) => {
        if (tbl.headers.length !== expected.headers.length)
          return false
        if (tbl.headers.some((h, i) => h !== expected.headers[i]))
          return false
        if (tbl.rows.length !== expected.rows.length)
          return false

        return tbl.rows.every((row, rIdx) => {
          const expRow = expected.rows[rIdx]!
          return row.length === expRow.length && row.every((cell, cIdx) => cell === expRow[cIdx])
        })
      })
      if (structuredMatch)
        return
    }

    // Fallback: verify rendered headers and rows appear in order in stdout/output
    let cursor = 0

    for (const header of expected.headers) {
      const idx = cleanOutput.indexOf(header, cursor)
      if (idx === -1) {
        throw new Error(
          `Expected table header ${JSON.stringify(header)} in output, but it was not found.\nOutput:\n${cleanOutput}`,
        )
      }

      cursor = idx + header.length
    }

    for (const row of expected.rows) {
      for (const cell of row) {
        if (cell === '')
          continue

        const idx = cleanOutput.indexOf(cell, cursor)
        if (idx === -1) {
          throw new Error(
            `Expected table cell ${JSON.stringify(cell)} in output, but it was not found in order.\nOutput:\n${cleanOutput}`,
          )
        }

        cursor = idx + cell.length
      }
    }
  }

  async run(): Promise<CommandResult> {
    const { result, recordedTables } = this.mode === 'in-process'
      ? await this.runInProcess()
      : await this.runSubprocess()

    this.verifyAssertions(result, recordedTables)
    return result
  }

  // Thenable rather than an eager Promise, so nothing runs until awaited and
  // all chained expectations/options have been applied first.
  then<TResult1 = CommandResult, TResult2 = never>(
    onFulfilled?: ((value: CommandResult) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.run().then(onFulfilled, onRejected)
  }
}

/**
 * Run a buddy command and capture/assert what it did.
 *
 * @example
 * ```ts
 * await command('greet John --loud')
 *   .expectsOutputToContain('HELLO, JOHN!')
 *   .assertSuccessful()
 * ```
 */
export function command(input: string | readonly string[]): PendingCommand {
  return new PendingCommand(input)
}

/**
 * Alias for {@link command}, returning a fluent {@link PendingCommand} builder.
 */
export function pendingCommand(input: string | readonly string[]): PendingCommand {
  return new PendingCommand(input)
}

/**
 * Run an interactive console command handler in-process with mocked prompts,
 * captured stdout/stderr, and full {@link PendingCommand} assertions.
 */
export function testCommand(handler: CommandHandler): PendingCommand {
  return new PendingCommand(handler)
}

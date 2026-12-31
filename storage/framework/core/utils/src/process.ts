import process from 'node:process'

/**
 * Laravel 11/12 `Process` fluent facade backed by `Bun.spawn`, with full
 * faking, sequence stubbing, piping, concurrent pools, and test assertions.
 */

export type ProcessCommand = string | readonly string[]
export type ProcessOutputHandler = (type: 'stdout' | 'stderr', data: string) => void

export interface ProcessResultOptions {
  command?: string
  output?: string
  errorOutput?: string
  exitCode?: number
}

export class ProcessFailedError extends Error {
  readonly result: ProcessResult

  constructor(result: ProcessResult, message?: string) {
    super(
      message
      ?? `The command "${result.command()}" failed with exit code ${result.exitCode()}.${result.errorOutput() ? `\n${result.errorOutput()}` : ''}`,
    )
    this.name = 'ProcessFailedError'
    this.result = result
  }
}

export class ProcessTimedOutError extends Error {
  readonly command: string
  readonly timeoutSeconds: number

  constructor(command: string, timeoutSeconds: number) {
    super(`The command "${command}" exceeded the timeout of ${timeoutSeconds} seconds.`)
    this.name = 'ProcessTimedOutError'
    this.command = command
    this.timeoutSeconds = timeoutSeconds
  }
}

export class ProcessResult {
  private readonly _command: string
  private readonly _output: string
  private readonly _errorOutput: string
  private readonly _exitCode: number

  constructor(options: ProcessResultOptions = {}) {
    this._command = options.command ?? ''
    this._output = options.output ?? ''
    this._errorOutput = options.errorOutput ?? ''
    this._exitCode = options.exitCode ?? 0
  }

  command(): string {
    return this._command
  }

  successful(): boolean {
    return this._exitCode === 0
  }

  failed(): boolean {
    return this._exitCode !== 0
  }

  exitCode(): number {
    return this._exitCode
  }

  output(): string {
    return this._output
  }

  errorOutput(): string {
    return this._errorOutput
  }

  seeInOutput(needle: string): boolean {
    return this._output.includes(needle)
  }

  seeInErrorOutput(needle: string): boolean {
    return this._errorOutput.includes(needle)
  }

  throw(callback?: (result: ProcessResult, error: ProcessFailedError) => void): this {
    if (this.failed()) {
      const error = new ProcessFailedError(this)
      if (callback)
        callback(this, error)
      throw error
    }
    return this
  }

  throwIf(
    condition: boolean | ((result: ProcessResult) => boolean),
    callback?: (result: ProcessResult, error: ProcessFailedError) => void,
  ): this {
    const shouldThrow = typeof condition === 'function' ? condition(this) : condition
    if (shouldThrow)
      return this.throw(callback)

    return this
  }
}

export type FakeProcessStubValue
  = | ProcessResult
    | FakeProcessSequence
    | string
    | ProcessResultOptions
    | ((pending: PendingProcess) => ProcessResult | string | ProcessResultOptions)

export type FakeProcessStubs
  = | FakeProcessStubValue
    | Record<string, FakeProcessStubValue>

/**
 * Deterministic sequence of fake process results for sequential invocations
 * matching the same pattern (Laravel's `Process::sequence()`).
 */
export class FakeProcessSequence {
  private readonly queue: ProcessResult[] = []
  private emptyResult?: ProcessResult
  private failWhenEmpty = false

  push(result: ProcessResult | string | ProcessResultOptions): this {
    this.queue.push(normalizeFakeResult(result))
    return this
  }

  whenEmpty(result: ProcessResult | string | ProcessResultOptions): this {
    this.emptyResult = normalizeFakeResult(result)
    this.failWhenEmpty = false
    return this
  }

  dontFailWhenEmpty(): this {
    this.failWhenEmpty = false
    return this
  }

  isEmpty(): boolean {
    return this.queue.length === 0
  }

  next(command: string): ProcessResult {
    if (this.queue.length > 0) {
      const next = this.queue.shift()!
      return new ProcessResult({
        command,
        output: next.output(),
        errorOutput: next.errorOutput(),
        exitCode: next.exitCode(),
      })
    }

    if (this.emptyResult) {
      return new ProcessResult({
        command,
        output: this.emptyResult.output(),
        errorOutput: this.emptyResult.errorOutput(),
        exitCode: this.emptyResult.exitCode(),
      })
    }

    if (this.failWhenEmpty) {
      throw new Error(`No more fake process results remaining in sequence for command "${command}".`)
    }

    return new ProcessResult({ command, exitCode: 0 })
  }
}

export interface InvokedProcess {
  readonly id: number | null
  running: () => boolean
  output: () => string
  errorOutput: () => string
  latestOutput: () => string
  latestErrorOutput: () => string
  signal: (sig?: number | NodeJS.Signals) => void
  stop: (sig?: number | NodeJS.Signals) => void
  wait: (onOutput?: ProcessOutputHandler) => Promise<ProcessResult>
}

interface RecordedProcessEntry {
  process: PendingProcess
  result: ProcessResult
}

let faking = false
let preventingStray = false
let fakeStubs: FakeProcessStubs | undefined
let recordedProcesses: RecordedProcessEntry[] = []

function formatCommand(command: ProcessCommand): string {
  return Array.isArray(command) ? command.join(' ') : String(command)
}

function wildcardMatches(pattern: string, value: string): boolean {
  if (pattern === '*' || pattern === value)
    return true

  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`, 's').test(value)
}

function normalizeFakeResult(
  raw: ProcessResult | string | ProcessResultOptions | undefined,
  command = '',
): ProcessResult {
  if (raw instanceof ProcessResult) {
    return new ProcessResult({
      command: raw.command() || command,
      output: raw.output(),
      errorOutput: raw.errorOutput(),
      exitCode: raw.exitCode(),
    })
  }

  if (typeof raw === 'string') {
    return new ProcessResult({ command, output: raw, exitCode: 0 })
  }

  if (raw && typeof raw === 'object') {
    return new ProcessResult({
      command: raw.command ?? command,
      output: raw.output ?? '',
      errorOutput: raw.errorOutput ?? '',
      exitCode: raw.exitCode ?? 0,
    })
  }

  return new ProcessResult({ command, exitCode: 0 })
}

function resolveFakeResult(pending: PendingProcess, commandStr: string): ProcessResult | null {
  if (!faking)
    return null

  const resolveStub = (stub: FakeProcessStubValue): ProcessResult => {
    if (stub instanceof FakeProcessSequence)
      return stub.next(commandStr)
    if (typeof stub === 'function')
      return normalizeFakeResult(stub(pending), commandStr)

    return normalizeFakeResult(stub, commandStr)
  }

  if (fakeStubs === undefined) {
    if (preventingStray) {
      throw new Error(`Attempted to run stray process: "${commandStr}".`)
    }

    return new ProcessResult({ command: commandStr, exitCode: 0 })
  }

  if (
    fakeStubs instanceof ProcessResult
    || fakeStubs instanceof FakeProcessSequence
    || typeof fakeStubs === 'string'
    || typeof fakeStubs === 'function'
  ) {
    return resolveStub(fakeStubs)
  }

  // Record<string, FakeProcessStubValue>
  const stubMap = fakeStubs as Record<string, FakeProcessStubValue>
  const entries = Object.entries(stubMap)
  // Exact match first, then wildcard patterns in declaration order
  for (const [pattern, stub] of entries) {
    if (pattern === commandStr)
      return resolveStub(stub)
  }

  for (const [pattern, stub] of entries) {
    if (pattern !== '*' && wildcardMatches(pattern, commandStr))
      return resolveStub(stub)
  }

  if (Object.prototype.hasOwnProperty.call(stubMap, '*')) {
    return resolveStub(stubMap['*']!)
  }

  if (preventingStray) {
    throw new Error(`Attempted to run stray process: "${commandStr}".`)
  }

  return null
}

function createFakeInvokedProcess(
  pending: PendingProcess,
  result: ProcessResult,
  onOutput?: ProcessOutputHandler,
): InvokedProcess {
  let stdoutCursor = 0
  let stderrCursor = 0
  let finished = false
  let emitted = false

  const emitOnce = (cb?: ProcessOutputHandler) => {
    if (emitted || pending.isQuiet())
      return

    emitted = true
    const handler = cb ?? onOutput
    if (!handler)
      return

    if (result.output())
      handler('stdout', result.output())
    if (result.errorOutput())
      handler('stderr', result.errorOutput())
  }

  return {
    id: null,
    running: () => !finished,
    output: () => result.output(),
    errorOutput: () => result.errorOutput(),
    latestOutput: () => {
      const slice = result.output().slice(stdoutCursor)
      stdoutCursor = result.output().length
      return slice
    },
    latestErrorOutput: () => {
      const slice = result.errorOutput().slice(stderrCursor)
      stderrCursor = result.errorOutput().length
      return slice
    },
    signal: () => {
      finished = true
    },
    stop: () => {
      finished = true
    },
    wait: async (cb?: ProcessOutputHandler) => {
      emitOnce(cb)
      finished = true
      return result
    },
  }
}

interface ManagedStreamReader {
  promise: Promise<void>
  cancel: () => void
}

function readStreamChunks(
  stream: ReadableStream<Uint8Array> | number | undefined,
  onChunk: (text: string) => void,
): ManagedStreamReader {
  if (!stream || typeof stream === 'number')
    return { promise: Promise.resolve(), cancel: () => {} }

  const reader = stream.getReader()
  let cancelled = false
  const cancel = () => {
    if (cancelled)
      return

    cancelled = true
    void reader.cancel().catch(() => {})
  }

  const decoder = new TextDecoder()
  const promise = (async () => {
    try {
      while (!cancelled) {
        const { done, value } = await reader.read()
        if (done || cancelled)
          break

        if (value) {
          const text = decoder.decode(value, { stream: true })
          if (text)
            onChunk(text)
        }
      }

      if (!cancelled) {
        const tail = decoder.decode()
        if (tail)
          onChunk(tail)
      }
    }
    catch {
      // Stream may error when cancelled or process is forcefully terminated
    }
    finally {
      try {
        reader.releaseLock()
      }
      catch {
        // Reader may already be released
      }
    }
  })()

  return { promise, cancel }
}

export class PendingProcess {
  private _cwd?: string
  private _env: Record<string, string | undefined> = {}
  private _timeoutSeconds: number | null = 60
  private _input?: string | Uint8Array
  private _quiet = false
  private _command?: ProcessCommand

  /** Set the working directory for the process. */
  path(directory: string): this {
    this._cwd = directory
    return this
  }

  /** Merge environment variables into the spawned process environment. */
  env(variables: Record<string, string | undefined>): this {
    this._env = { ...this._env, ...variables }
    return this
  }

  /** Set the execution timeout in seconds. */
  timeout(seconds: number): this {
    this._timeoutSeconds = seconds
    return this
  }

  /** Disable execution timeout. */
  forever(): this {
    this._timeoutSeconds = null
    return this
  }

  /** Provide standard input to pipe into the process. */
  input(data: string | Uint8Array): this {
    this._input = data
    return this
  }

  /** Suppress output callback streaming. */
  quietly(): this {
    this._quiet = true
    return this
  }

  /** Pre-configure the command to run. */
  command(cmd: ProcessCommand): this {
    this._command = cmd
    return this
  }

  getPath(): string | undefined {
    return this._cwd
  }

  getEnv(): Record<string, string | undefined> {
    return { ...this._env }
  }

  getTimeout(): number | null {
    return this._timeoutSeconds
  }

  getInput(): string | Uint8Array | undefined {
    return this._input
  }

  isQuiet(): boolean {
    return this._quiet
  }

  getCommand(): string {
    return this._command ? formatCommand(this._command) : ''
  }

  /** Execute the command and await its `ProcessResult`. */
  async run(command?: ProcessCommand, onOutput?: ProcessOutputHandler): Promise<ProcessResult> {
    const invoked = this.start(command, onOutput)
    return invoked.wait()
  }

  /** Start the command asynchronously and return an `InvokedProcess` handle. */
  start(command?: ProcessCommand, onOutput?: ProcessOutputHandler): InvokedProcess {
    const targetCmd = command ?? this._command
    if (!targetCmd || (Array.isArray(targetCmd) && targetCmd.length === 0)) {
      throw new Error('Process requires a command to execute.')
    }

    this._command = targetCmd
    const commandStr = formatCommand(targetCmd)

    // Check fake stubs first
    const fakeResult = resolveFakeResult(this, commandStr)

    if (fakeResult) {
      recordedProcesses.push({ process: this, result: fakeResult })
      return createFakeInvokedProcess(this, fakeResult, onOutput)
    }

    if (preventingStray) {
      throw new Error(`Attempted to run stray process: "${commandStr}".`)
    }

    const argv: string[] = Array.isArray(targetCmd)
      ? [...targetCmd]
      : ['sh', '-c', String(targetCmd)]

    const mergedEnv: Record<string, string> = {}

    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined)
        mergedEnv[k] = v
    }

    for (const [k, v] of Object.entries(this._env)) {
      if (v === undefined)
        delete mergedEnv[k]
      else
        mergedEnv[k] = v
    }

    const stdinOption = this._input !== undefined
      ? new Blob([typeof this._input === 'string' ? this._input : new Uint8Array(this._input)])
      : 'ignore'

    const ownProcessGroup = process.platform !== 'win32'
    const proc = Bun.spawn(argv, {
      cwd: this._cwd,
      env: mergedEnv,
      stdin: stdinOption,
      stdout: 'pipe',
      stderr: 'pipe',
      ...(ownProcessGroup ? { detached: true } : {}),
    })

    const signalTree = (sig: number | NodeJS.Signals = 'SIGTERM') => {
      if (ownProcessGroup && typeof proc.pid === 'number' && proc.pid > 0) {
        try {
          process.kill(-proc.pid, sig)
        }
        catch {
          // Process group may already have exited
        }
      }

      try {
        proc.kill(sig)
      }
      catch {
        // Process may already have exited
      }
    }

    let stdoutBuffer = ''
    let stderrBuffer = ''
    let stdoutCursor = 0
    let stderrCursor = 0
    let exited = false
    let timedOut = false
    let liveOutputHandler: ProcessOutputHandler | undefined = onOutput

    const stdoutReader = readStreamChunks(proc.stdout, (chunk) => {
      stdoutBuffer += chunk
      if (!this._quiet && liveOutputHandler)
        liveOutputHandler('stdout', chunk)
    })

    const stderrReader = readStreamChunks(proc.stderr, (chunk) => {
      stderrBuffer += chunk
      if (!this._quiet && liveOutputHandler)
        liveOutputHandler('stderr', chunk)
    })

    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined

    if (this._timeoutSeconds !== null && this._timeoutSeconds > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true
        signalTree('SIGTERM')
        killTimer = setTimeout(() => {
          signalTree('SIGKILL')
          stdoutReader.cancel()
          stderrReader.cancel()
        }, 200)
        if (typeof killTimer.unref === 'function')
          killTimer.unref()
      }, this._timeoutSeconds * 1000)
    }

    const completion = (async (): Promise<ProcessResult> => {
      try {
        const exitCode = await proc.exited

        if (timedOut) {
          // Ensure any surviving grandchildren holding stdout/stderr pipes open are terminated
          signalTree('SIGKILL')
          stdoutReader.cancel()
          stderrReader.cancel()
        }

        await Promise.all([stdoutReader.promise, stderrReader.promise])
        exited = true

        if (timedOut && this._timeoutSeconds !== null) {
          throw new ProcessTimedOutError(commandStr, this._timeoutSeconds)
        }

        const result = new ProcessResult({
          command: commandStr,
          output: stdoutBuffer,
          errorOutput: stderrBuffer,
          exitCode,
        })
        if (faking)
          recordedProcesses.push({ process: this, result })
        return result
      }
      finally {
        if (timeoutTimer)
          clearTimeout(timeoutTimer)
        if (killTimer)
          clearTimeout(killTimer)
      }
    })()

    // Prevent unhandled rejection when `.start()` times out before `.wait()` is awaited
    void completion.catch(() => {})

    return {
      id: proc.pid ?? null,
      running: () => !exited,
      output: () => stdoutBuffer,
      errorOutput: () => stderrBuffer,
      latestOutput: () => {
        const slice = stdoutBuffer.slice(stdoutCursor)
        stdoutCursor = stdoutBuffer.length
        return slice
      },
      latestErrorOutput: () => {
        const slice = stderrBuffer.slice(stderrCursor)
        stderrCursor = stderrBuffer.length
        return slice
      },
      signal: (sig?: number | NodeJS.Signals) => {
        signalTree(sig)
      },
      stop: (sig?: number | NodeJS.Signals) => {
        signalTree(sig)
      },
      wait: async (cb?: ProcessOutputHandler) => {
        if (cb)
          liveOutputHandler = cb
        return completion
      },
    }
  }
}

export class ProcessPipe {
  readonly commands: PendingProcess[] = []

  command(cmd: ProcessCommand): PendingProcess {
    const pending = new PendingProcess().command(cmd)
    this.commands.push(pending)
    return pending
  }

  path(directory: string): PendingProcess {
    const pending = new PendingProcess().path(directory)
    this.commands.push(pending)
    return pending
  }

  env(variables: Record<string, string | undefined>): PendingProcess {
    const pending = new PendingProcess().env(variables)
    this.commands.push(pending)
    return pending
  }

  timeout(seconds: number): PendingProcess {
    const pending = new PendingProcess().timeout(seconds)
    this.commands.push(pending)
    return pending
  }
}

export class ProcessPool {
  readonly entries: Array<{ key: string | number, process: PendingProcess }> = []

  as(key: string): PendingProcess {
    const pending = new PendingProcess()
    this.entries.push({ key, process: pending })
    return pending
  }

  command(cmd: ProcessCommand): PendingProcess {
    const pending = new PendingProcess().command(cmd)
    this.entries.push({ key: this.entries.length, process: pending })
    return pending
  }

  path(directory: string): PendingProcess {
    const pending = new PendingProcess().path(directory)
    this.entries.push({ key: this.entries.length, process: pending })
    return pending
  }
}

export class ProcessPoolResults {
  private readonly map: Record<string, ProcessResult>

  constructor(results: Record<string, ProcessResult>) {
    this.map = results
  }

  get(key: string | number): ProcessResult | undefined {
    return this.map[String(key)]
  }

  results(): Record<string, ProcessResult> {
    return { ...this.map }
  }

  successful(): boolean {
    return Object.values(this.map).every(r => r.successful())
  }

  failed(): boolean {
    return Object.values(this.map).some(r => r.failed())
  }
}

export type ProcessMatcher = string | ((process: PendingProcess, result: ProcessResult) => boolean)

function matchesProcess(matcher: ProcessMatcher, entry: RecordedProcessEntry): boolean {
  if (typeof matcher === 'string')
    return wildcardMatches(matcher, entry.process.getCommand())

  return Boolean(matcher(entry.process, entry.result))
}

/**
 * Laravel 11/12 `Process` facade.
 */
export class Process {
  static path(directory: string): PendingProcess {
    return new PendingProcess().path(directory)
  }

  static env(variables: Record<string, string | undefined>): PendingProcess {
    return new PendingProcess().env(variables)
  }

  static timeout(seconds: number): PendingProcess {
    return new PendingProcess().timeout(seconds)
  }

  static forever(): PendingProcess {
    return new PendingProcess().forever()
  }

  static input(data: string | Uint8Array): PendingProcess {
    return new PendingProcess().input(data)
  }

  static quietly(): PendingProcess {
    return new PendingProcess().quietly()
  }

  static command(cmd: ProcessCommand): PendingProcess {
    return new PendingProcess().command(cmd)
  }

  static run(command: ProcessCommand, onOutput?: ProcessOutputHandler): Promise<ProcessResult> {
    return new PendingProcess().run(command, onOutput)
  }

  static start(command: ProcessCommand, onOutput?: ProcessOutputHandler): InvokedProcess {
    return new PendingProcess().start(command, onOutput)
  }

  /**
   * Pipe the stdout of each command into the stdin of the next command.
   * Stops early and returns the failing result if any stage exits non-zero.
   */
  static async pipe(
    commandsOrCallback: readonly ProcessCommand[] | ((pipe: ProcessPipe) => void),
    onOutput?: ProcessOutputHandler,
  ): Promise<ProcessResult> {
    const pipeline = new ProcessPipe()

    if (typeof commandsOrCallback === 'function') {
      commandsOrCallback(pipeline)
    }
    else {
      for (const cmd of commandsOrCallback) {
        pipeline.command(cmd)
      }
    }

    if (pipeline.commands.length === 0) {
      return new ProcessResult({ exitCode: 0 })
    }

    let previousOutput: string | undefined
    let lastResult = new ProcessResult({ exitCode: 0 })

    for (let i = 0; i < pipeline.commands.length; i++) {
      const stage = pipeline.commands[i]!

      if (previousOutput !== undefined) {
        stage.input(previousOutput)
      }

      const isLast = i === pipeline.commands.length - 1
      lastResult = await stage.run(undefined, isLast ? onOutput : undefined)
      if (lastResult.failed())
        return lastResult

      previousOutput = lastResult.output()
    }

    return lastResult
  }

  /**
   * Run multiple processes concurrently and return their indexed/named results.
   */
  static async pool(callback: (pool: ProcessPool) => void): Promise<ProcessPoolResults> {
    const pool = new ProcessPool()
    callback(pool)

    const resolved = await Promise.all(
      pool.entries.map(async entry => ({
        key: String(entry.key),
        result: await entry.process.run(),
      })),
    )

    const resultsMap: Record<string, ProcessResult> = {}
    for (const item of resolved) {
      resultsMap[item.key] = item.result
    }
    return new ProcessPoolResults(resultsMap)
  }

  /** Enable process faking with optional command stubs or dynamic handler. */
  static fake(stubs?: FakeProcessStubs): typeof Process {
    faking = true
    fakeStubs = stubs
    recordedProcesses = []
    return Process
  }

  /** Throw an error whenever an unfaked command attempts to execute. */
  static preventStrayProcesses(prevent = true): typeof Process {
    preventingStray = prevent
    return Process
  }

  /** Create a `ProcessResult` instance for use in `Process.fake(...)` stubs. */
  static result(options: ProcessResultOptions | string = {}): ProcessResult {
    return normalizeFakeResult(options)
  }

  /** Create a `FakeProcessSequence` for stubbing sequential command invocations. */
  static sequence(): FakeProcessSequence {
    return new FakeProcessSequence()
  }

  /** Assert that a process matching `matcher` ran at least once. */
  static assertRan(matcher: ProcessMatcher): void {
    const matched = recordedProcesses.some(entry => matchesProcess(matcher, entry))

    if (!matched) {
      const ran = recordedProcesses.map(e => `"${e.process.getCommand()}"`).join(', ') || 'none'
      throw new Error(`Expected matching process to have run, but none matched. Ran: [${ran}].`)
    }
  }

  /** Assert that a process matching `matcher` ran exactly `times` times. */
  static assertRanTimes(matcher: ProcessMatcher, times: number): void {
    const count = recordedProcesses.filter(entry => matchesProcess(matcher, entry)).length
    if (count !== times) {
      throw new Error(`Expected matching process to run ${times} time(s), but it ran ${count} time(s).`)
    }
  }

  /** Assert that no process matching `matcher` ran. */
  static assertNotRan(matcher: ProcessMatcher): void {
    const matched = recordedProcesses.find(entry => matchesProcess(matcher, entry))
    if (matched) {
      throw new Error(`Unexpected process ran: "${matched.process.getCommand()}".`)
    }
  }

  /** Alias for `Process.assertNotRan(matcher)`. */
  static assertDidntRun(matcher: ProcessMatcher): void {
    Process.assertNotRan(matcher)
  }

  /** Assert that zero processes ran. */
  static assertNothingRan(): void {
    if (recordedProcesses.length > 0) {
      const ran = recordedProcesses.map(e => `"${e.process.getCommand()}"`).join(', ')
      throw new Error(`Expected no processes to run, but ${recordedProcesses.length} ran: [${ran}].`)
    }
  }

  /** Restore real process execution and clear all fake state & recorded history. */
  static restore(): void {
    faking = false
    preventingStray = false
    fakeStubs = undefined
    recordedProcesses = []
  }
}

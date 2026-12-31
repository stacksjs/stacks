import type { Result } from '@stacksjs/error-handling'
import type { CliOptions, ErrorLike, SpawnOptions, Subprocess } from '@stacksjs/types'
import process from 'node:process'
import { err, handleError, ok } from '@stacksjs/error-handling'
import { ExitCode } from '@stacksjs/types'
import { log } from '@stacksjs/logging'
import { italic } from './utils'

/**
 * Execute a command.
 *
 * @param command The command to execute.
 * @param options The options to pass to the command.
 * @returns The result of the command.
 * @example
 * ```ts
 * const result = await exec('ls')
 *
 * if (result.isErr)
 *   console.error(result.error)
 * else
 *   console.log(result)
 * ```
 * @example
 * ```ts
 * const result = await exec('ls', { cwd: '/home' })
 * ```
 */
function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  }
  catch (error: unknown) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

async function settleProcessTree(
  proc: Subprocess<SpawnOptions.Writable, SpawnOptions.Readable, SpawnOptions.Readable>,
  ownProcessGroup: boolean,
): Promise<void> {
  const pid = proc.pid
  const posixGroup = ownProcessGroup && process.platform !== 'win32' && typeof pid === 'number' && pid > 0

  const signalTree = (signal: NodeJS.Signals) => {
    if (posixGroup) {
      try { process.kill(-pid, signal) }
      catch { /* group may have already exited */ }
    }

    try { proc.kill(signal) }
    catch { /* child may have already exited */ }
  }

  signalTree('SIGTERM')
  const termDeadline = Date.now() + 250

  while (Date.now() < termDeadline) {
    if (proc.exitCode !== null && (!posixGroup || !isProcessGroupAlive(pid)))
      return

    await Promise.race([proc.exited, Bun.sleep(20)])
  }

  // Escalate to SIGKILL for TERM-ignoring descendants and wait until both the
  // direct child and its process group have settled (stacksjs/stacks#3207).
  signalTree('SIGKILL')
  await Promise.race([proc.exited, Bun.sleep(2000)])

  if (posixGroup) {
    const killDeadline = Date.now() + 1500

    while (Date.now() < killDeadline && isProcessGroupAlive(pid)) {
      try { process.kill(-pid, 'SIGKILL') }
      catch { break }
      await Bun.sleep(25)
    }
  }
}

/**
 * Parse a command string into an argv array, stripping surrounding single and
 * double quotes while preserving whitespace inside quotes and supporting
 * standard escape sequences. Returns `null` for empty or unterminated input.
 */
export function parseCommandArgs(command: string): string[] | null {
  const args: string[] = []
  let current = ''
  let hasToken = false
  let quote: '"' | '\'' | null = null

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!

    if (quote === '\'') {
      if (ch === '\'') {
        quote = null
      }
      else {
        current += ch
      }
      continue
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null
      }
      else if (ch === '\\' && i + 1 < command.length) {
        const next = command[i + 1]!

        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next
          i++
        }
        else {
          current += ch
        }
      }
      else {
        current += ch
      }
      continue
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current)
        current = ''
        hasToken = false
      }
      continue
    }

    if (ch === '\'' || ch === '"') {
      quote = ch
      hasToken = true
      continue
    }

    if (ch === '\\' && i + 1 < command.length) {
      current += command[i + 1]!
      hasToken = true
      i++
      continue
    }

    current += ch
    hasToken = true
  }

  if (quote !== null)
    return null

  if (hasToken)
    args.push(current)

  return args.length > 0 ? args : null
}

function commandInput(options?: CliOptions): SpawnOptions.Writable {
  const stdin = options?.stdin === undefined ? options?.stdio?.[0] : options.stdin
  if (stdin !== undefined && stdin !== 'pipe')
    return stdin === null ? 'ignore' : stdin

  // exec waits for exit before returning the process. A caller cannot write to
  // an open pipe at that point, so let Bun deliver the input and close it.
  const input = options?.input
  if (input === undefined)
    return stdin === 'pipe' ? 'ignore' : 'inherit'

  return typeof input === 'string' ? Buffer.from(input) : input
}

/**
 * A command that ran to the end and answered with a non-zero code, under
 * `childReportsFailure`. One that never started or was killed is not this:
 * nobody has explained that failure yet.
 */
export class CommandExitError extends Error {
  constructor(command: string[], readonly exitCode: number) {
    super(`Command exited with code ${exitCode}: ${command.join(' ')}`)
    this.name = 'CommandExitError'
  }
}

export async function exec(command: string | string[], options?: CliOptions): Promise<Result<Subprocess, Error>> {
  const cmd = Array.isArray(command) ? command : parseCommandArgs(command)

  if (!cmd || cmd.length === 0)
    return err(handleError(`Failed to parse command: ${Array.isArray(command) ? command.join(' ') : command}`, options))

  const cwd = options?.cwd ?? process.cwd()
  const timeoutMs = options?.timeoutMs
  const ownProcessGroup = Boolean((timeoutMs || options?.forwardSignals) && process.platform !== 'win32')

  // Each stream as the caller asked for it, from `stdin`/`stdout`/`stderr` or a
  // `stdio` triple. stdout used to follow stdin whenever stdin was set - and
  // `runCommand` always sets it - so `runCommand(cmd, { stdout: 'pipe' })`
  // never piped, `runProcess` (which asks through `stdio`) never piped
  // either, and callers that needed a command's output went around both.
  const [, stdioOut, stdioErr] = Array.isArray(options?.stdio) ? options.stdio : []
  const quiet = options?.silent || options?.quiet

  let proc: Subprocess<SpawnOptions.Writable, SpawnOptions.Readable, SpawnOptions.Readable> | undefined
  let pendingSignal: NodeJS.Signals | undefined
  let stopSignalForwarding: (() => void) | undefined

  const forwardSignal = (signal: NodeJS.Signals) => {
    if (!proc) {
      pendingSignal = signal
      return
    }

    if (proc.exitCode !== null || proc.signalCode)
      return

    if (ownProcessGroup && typeof proc.pid === 'number' && proc.pid > 0) {
      try { process.kill(-proc.pid, signal) }
      catch { /* The child group can exit between the check and signal delivery. */ }
    }

    try { proc.kill(signal) }
    catch { /* The child can exit between the check and signal delivery. */ }
  }

  if (options?.forwardSignals) {
    const interrupt = () => forwardSignal('SIGINT')
    const terminate = () => forwardSignal('SIGTERM')
    process.on('SIGINT', interrupt)
    process.on('SIGTERM', terminate)
    stopSignalForwarding = () => {
      process.off('SIGINT', interrupt)
      process.off('SIGTERM', terminate)
    }
  }

  try {
    proc = Bun.spawn(cmd, {
      stdin: commandInput(options),
      stdout: (quiet ? 'ignore' : (options?.stdout ?? stdioOut ?? 'inherit')) as SpawnOptions.Readable,
      stderr: (quiet ? 'ignore' : (options?.stderr ?? stdioErr ?? 'inherit')) as SpawnOptions.Readable,
      ...(ownProcessGroup ? { detached: true } : {}),
      cwd,
      env: { ...process.env, ...options?.env },
      onExit(
        subprocess: Subprocess<SpawnOptions.Writable, SpawnOptions.Readable, SpawnOptions.Readable>,
        exitCode: number | null,
        signalCode: number | null,
        error: ErrorLike | undefined,
      ) {
        exitHandler('spawn', subprocess, exitCode, signalCode, error)
      },
    })
  }
  catch (error) {
    stopSignalForwarding?.()
    throw error
  }

  if (pendingSignal)
    forwardSignal(pendingSignal)
  if (stopSignalForwarding)
    void proc.exited.then(stopSignalForwarding, stopSignalForwarding)

  let timeoutId: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const exited = await Promise.race([
    proc.exited,
    new Promise<number>((resolve) => {
      if (!timeoutMs)
        return

      timeoutId = setTimeout(() => {
        timedOut = true
        resolve(ExitCode.FatalError)
      }, timeoutMs)
    }),
  ])

  if (timeoutId)
    clearTimeout(timeoutId)

  if (timedOut) {
    await settleProcessTree(proc, ownProcessGroup)
    return err(handleError(`Command timed out after ${timeoutMs}ms: ${italic(cmd.join(' '))} in ${italic(cwd)}`, options))
  }

  if (exited === ExitCode.Success)
    return ok(proc)

  // Signal-induced exits during shutdown (parent receives SIGINT / SIGTERM
  // and propagates to children, or the user backgrounds with `&` and runs
  // `kill %1`) are not actionable failures — they're the expected end of
  // a dev-server lifetime. `handleError` always console.errors the
  // message, so calling it on shutdown floods the terminal with
  // `Failed to execute command: bun --watch …/api.ts`-style noise that
  // looks like a crash. Return a quiet Err instead so callers' catch
  // chains still fire but the user doesn't see false alarms.
  // `proc.signalCode` is e.g. 'SIGTERM'; `proc.exitCode === null` covers
  // the case where the child died without setting an exit code.
  const sig = (proc as unknown as { signalCode?: string | null }).signalCode
  if (sig === 'SIGTERM' || sig === 'SIGINT' || sig === 'SIGKILL' || (proc.exitCode === null && exited !== ExitCode.Success)) {
    return err(new Error(`Command terminated by ${sig ?? 'signal'}: ${cmd.join(' ')}`))
  }

  if (options?.childReportsFailure)
    return err(new CommandExitError(cmd, exited))

  return err(handleError(`Failed to execute command: ${italic(cmd.join(' '))} in ${italic(cwd)}`, options))
}

/**
 * Execute a command and return result.
 *
 * @param command The command to execute.
 * @returns The result of the command.
 * @example
 * ```ts
 * const output = execSync('ls')
 *
 * console.log(output)
 * ```
 * @example
 * ```ts
 * const output = execSync('ls', { cwd: '/home' })
 * ```
 */
export async function execSync(command: string | string[], options?: CliOptions): Promise<string> {
  const cmd = Array.isArray(command) ? command : parseCommandArgs(command)

  if (!cmd || cmd.length === 0) {
    const raw = Array.isArray(command) ? command.join(' ') : command
    log.error(`Failed to parse command: ${raw}`, options)
    throw new Error(`Failed to parse command: ${raw}`)
  }

  const timeout = typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : undefined

  const proc = Bun.spawnSync(cmd, {
    ...(options as Parameters<typeof Bun.spawnSync>[1]),
    ...(timeout !== undefined ? { timeout } : {}),
    stdio: undefined,
    stdin: commandInput(options),
    stdout: (options?.stdout ?? options?.stdio?.[1] ?? 'pipe') as SpawnOptions.Readable,
    stderr: (options?.stderr ?? options?.stdio?.[2] ?? 'inherit') as SpawnOptions.Readable,
    cwd: options?.cwd ?? process.cwd(),
    env: { ...process.env, ...options?.env },
    onExit(
      subprocess: Subprocess<SpawnOptions.Writable, SpawnOptions.Readable, SpawnOptions.Readable>,
      exitCode: number | null,
      signalCode: number | null,
      error: ErrorLike | undefined,
    ) {
      exitHandler('spawnSync', subprocess, exitCode, signalCode, error)
    },
  })

  const stdout = proc.stdout?.toString() ?? ''

  // `onExit` above cannot help here: it only logs at debug, and its own comment
  // notes that an onExit callback cannot propagate an exception. So unless the
  // caller opts in, a command that exited non-zero is indistinguishable from
  // one that succeeded and printed nothing. `bump.ts` ran `git commit`,
  // `git tag` and two `git push` calls through this and would report a
  // successful release even when every one of them was rejected.
  if (options?.throwOnError && proc.exitCode !== 0) {
    const stderr = proc.stderr?.toString() ?? ''
    const detail = (stderr.trim() || stdout.trim() || '(no output)').split('\n').slice(0, 5).join('\n')
    const status = proc.exitCode !== null ? `exit code ${proc.exitCode}` : `signal ${proc.signalCode ?? 'unknown'}`
    throw new Error(`Command failed with ${status}: ${cmd.join(' ')}\n${detail}`)
  }

  return stdout
}

function exitHandler(
  type: 'spawn' | 'spawnSync',
  _subprocess: Subprocess,
  exitCode: number | null,
  signalCode: number | null,
  error?: Error,
) {
  log.debug(`exitHandler: ${type}, exitCode: ${exitCode}, signalCode: ${signalCode}`)

  if (error) {
    // Log but don't throw — onExit callbacks can't propagate exceptions.
    // The caller checks proc.exited for the exit code instead.
    log.debug('Process error:', error.message)
  }
}

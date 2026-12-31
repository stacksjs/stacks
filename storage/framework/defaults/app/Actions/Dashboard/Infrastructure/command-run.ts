import { spawn } from 'node:child_process'
import { resolveCommands } from '@stacksjs/cli'
import { isLocalDeployment } from '@stacksjs/env'
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import process from 'node:process'
import { parseCommandSource } from '../Source/source-inventory'

/**
 * Running an app command from the dashboard's Commands page.
 *
 * A run starts a process on the server from a web request, so it is offered
 * only where the dashboard is the developer's own: a local deployment, the
 * same line the dashboard API's admin guard draws. Only a command the
 * inventory lists can run, as `./buddy <name>` with the typed arguments as
 * separate words. No shell sees them, the command gets no input, and the run
 * has a deadline and a cap on the output it returns.
 */

export const RUN_TIMEOUT_MS = 60_000
export const RUN_OUTPUT_LIMIT = 256 * 1024
const ARGUMENTS_LIMIT = 2000

/** Why a hosted dashboard does not run commands, shown beside the disabled control. */
export const RUN_LOCAL_ONLY_REASON = 'Commands run from the dashboard only when it runs locally. On a hosted deployment, run them on the server with ./buddy.'

export interface CommandRunPolicy {
  allowed: boolean
  reason: string | null
}

export function commandRunPolicy(): CommandRunPolicy {
  return isLocalDeployment() ? { allowed: true, reason: null } : { allowed: false, reason: RUN_LOCAL_ONLY_REASON }
}

export class CommandArgumentsError extends Error {}

/**
 * What was typed after the command name, as argv: split on whitespace, with
 * single and double quotes grouping words and a backslash taking the next
 * character literally. Nothing else is special, because no shell runs it.
 */
export function splitCommandArguments(input: string): string[] {
  if (input.length > ARGUMENTS_LIMIT)
    throw new CommandArgumentsError(`Arguments are limited to ${ARGUMENTS_LIMIT} characters.`)
  if (/[\0\r\n]/.test(input))
    throw new CommandArgumentsError('Type the arguments on one line.')

  const args: string[] = []
  let current = ''
  let inWord = false
  let quote: '"' | '\'' | null = null

  for (let index = 0; index < input.length; index++) {
    const char = input[index]!

    if (quote) {
      if (char === quote)
        quote = null
      else if (char === '\\' && quote === '"' && (input[index + 1] === '"' || input[index + 1] === '\\'))
        current += input[++index]
      else
        current += char
      continue
    }

    if (char === '"' || char === '\'') {
      quote = char
      inWord = true
    }
    else if (char === '\\' && index + 1 < input.length) {
      current += input[++index]
      inWord = true
    }
    else if (/\s/.test(char)) {
      if (inWord)
        args.push(current)
      current = ''
      inWord = false
    }
    else {
      current += char
      inWord = true
    }
  }

  if (quote)
    throw new CommandArgumentsError(`Close the ${quote === '"' ? 'double' : 'single'} quote.`)

  if (inWord)
    args.push(current)
  return args
}

export interface CommandSourceItem {
  name: string
  description: string
  path: string
  origin: 'Application' | 'Framework'
  modifiedAt: string
  aliases?: string[]
  options?: string[]
}

/** Every command under app/Commands, read from its source, and how many app/Commands.ts registers. */
export async function commandInventory(projectRoot: string): Promise<{ items: CommandSourceItem[], registered: number }> {
  // Every file under app/Commands is a command; app/Commands.ts is an
  // optional overlay. Listing only registry entries used to hide any
  // command the project never bothered to register - which, now that
  // registering is unnecessary, would have been most of them.
  const commands = await resolveCommands({
    commandsDir: join(projectRoot, 'app/Commands'),
    registryPath: join(projectRoot, 'app/Commands.ts'),
  })
  const resolved = await Promise.all(commands.map(async (command) => {
    try {
      const [source, info] = await Promise.all([
        readFile(command.path, 'utf8'),
        stat(command.path),
      ])
      return parseCommandSource(
        source,
        relative(projectRoot, command.path),
        command.signature ?? command.file,
        command.aliases,
        info.mtime.toISOString(),
      ) as CommandSourceItem
    }
    catch {
      return null
    }
  }))
  const items = resolved.filter((item): item is CommandSourceItem => item !== null)
  return { items, registered: commands.filter(command => command.source === 'registry').length }
}

export interface CommandRunResult {
  command: string
  args: string[]
  /** null when the run was stopped at its deadline. */
  exitCode: number | null
  stdout: string
  stderr: string
  durationMs: number
  timedOut: boolean
  /** Some output was dropped to stay within the limit. */
  truncated: boolean
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g')

/** Keep at most `limit` characters of what a stream writes. */
function collect(stream: NodeJS.ReadableStream, limit: number): () => { text: string, truncated: boolean } {
  let text = ''
  let truncated = false
  stream.setEncoding('utf8')
  stream.on('data', (chunk: string) => {
    if (truncated)
      return

    text += chunk

    if (text.length > limit) {
      text = text.slice(0, limit)
      truncated = true
    }
  })
  return () => ({ text, truncated })
}

/**
 * Run `./buddy <command> ...args` in the project: no shell, no input, bounded
 * time and output.
 *
 * The run gets a process group of its own. `./buddy` starts Bun, and a command
 * may start more; stopping only the first process at the deadline left the
 * rest holding the output pipes, so the run waited on them past its deadline.
 */
export async function runProjectCommand(projectRoot: string, command: string, args: string[], options: { timeoutMs?: number, outputLimit?: number } = {}): Promise<CommandRunResult> {
  const timeoutMs = options.timeoutMs ?? RUN_TIMEOUT_MS
  const limit = options.outputLimit ?? RUN_OUTPUT_LIMIT
  const launcher = join(projectRoot, 'buddy')
  if (!existsSync(launcher))
    throw new Error('This project has no ./buddy launcher to run commands with.')

  const started = performance.now()
  const child = spawn(launcher, [command, ...args], {
    cwd: projectRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' },
    detached: process.platform !== 'win32',
  })
  const stdout = collect(child.stdout!, limit)
  const stderr = collect(child.stderr!, limit)
  const signalGroup = (signal: NodeJS.Signals): void => {
    if (!child.pid)
      return

    if (process.platform === 'win32') {
      try {
        const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
        killer.unref()
      }
      catch {
        try { child.kill(signal) }
        catch {}
      }

      return
    }

    try {
      process.kill(-child.pid, signal)
    }
    catch {
      try { child.kill(signal) }
      catch {}
    }
  }

  let timedOut = false
  const timers: ReturnType<typeof setTimeout>[] = []
  timers.push(setTimeout(() => {
    timedOut = true
    signalGroup('SIGTERM')
    timers.push(setTimeout(() => {
      signalGroup('SIGKILL')
      // A process that left the group can still hold a pipe; stop reading it.
      timers.push(setTimeout(() => {
        child.stdout?.destroy()
        child.stderr?.destroy()
      }, 1000))
    }, 2000))
  }, timeoutMs))

  try {
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', code => resolve(code))
    })
    const out = stdout()
    const err = stderr()
    return {
      command,
      args,
      exitCode: timedOut ? null : exitCode,
      stdout: out.text.replace(ANSI, ''),
      stderr: err.text.replace(ANSI, ''),
      durationMs: Math.round(performance.now() - started),
      timedOut,
      truncated: out.truncated || err.truncated,
    }
  }
  finally {
    for (const timer of timers)
      clearTimeout(timer)
    // Reap any surviving grandchildren in the detached process group.
    signalGroup('SIGKILL')
  }
}

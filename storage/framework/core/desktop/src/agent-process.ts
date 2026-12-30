import process from 'node:process'

/**
 * Helper processes of a desktop app (`desktop.webview.agent.processes`).
 *
 * Some work cannot live in the agent: a SQLite query cannot be interrupted
 * from inside the process that runs it, and a result too big for memory should
 * not take the window down with it. An installed app has no Bun and no source
 * files to start a second program from, so the app's own executable is started
 * again and told which of its compiled-in modules to run.
 */

/** Names the helper a started copy of the app should be. Never set for the app itself. */
export const AGENT_PROCESS_ENV = 'STACKS_AGENT_PROCESS'

export type AgentProcessModules = Record<string, () => Promise<unknown>>

/** `Bun.spawn`'s options, `ipc` and `serialization` among them. */
export type AgentProcessOptions = Bun.SpawnOptions.OptionsObject<Bun.SpawnOptions.Writable, Bun.SpawnOptions.Readable, Bun.SpawnOptions.Readable>

interface AgentProcessRegistry {
  names: string[]
  command: string[]
}

// On globalThis: in development the entry and the app's own code can load two copies of this module.
const REGISTRY = Symbol.for('stacks.desktop.agentProcesses')

/** How to start this program again: a compiled app by itself, a script by its runtime and file. */
export function selfCommand(options: { execPath?: string, execArgv?: string[], main?: string } = {}): string[] {
  const { execPath = process.execPath, execArgv = process.execArgv, main = Bun.main } = options
  // Where Bun keeps the modules inside a compiled executable, on Unix and on Windows.
  const compiled = /^(?:\/\$bunfs\/|[a-z]:[\\/]~BUN[\\/])/i.test(main)
  return compiled ? [execPath] : [execPath, ...execArgv, main]
}

/**
 * Called first by the generated entrypoint. In a helper process it runs the
 * helper and answers `true`, and nothing else of the app may start. In the app
 * itself it records what `spawnAgentProcess` can start and answers `false`.
 */
export async function enterAgentProcess(modules: AgentProcessModules, env: Record<string, string | undefined> = process.env): Promise<boolean> {
  const name = env[AGENT_PROCESS_ENV]
  if (!name) {
    const registry: AgentProcessRegistry = { names: Object.keys(modules), command: selfCommand() }
    ;(globalThis as Record<symbol, unknown>)[REGISTRY] = registry
    return false
  }
  // Whatever the helper starts is not a helper too.
  delete env[AGENT_PROCESS_ENV]
  if (!Object.hasOwn(modules, name)) throw new Error(`This app has no process named "${name}". It has: ${Object.keys(modules).join(', ') || 'none'}.`)
  const loaded = await modules[name]!() as { default?: unknown }
  if (typeof loaded.default !== 'function') throw new TypeError(`The module of the "${name}" process needs a default export that is a function.`)
  await loaded.default()
  return true
}

/**
 * Start one of the app's helper processes. Takes `Bun.spawn`'s options; pass
 * `ipc` to talk to it. The helper lives until it exits or is killed, so give
 * it `process.on('disconnect', () => process.exit())` to end with the app.
 *
 * @example
 * ```ts
 * // config/desktop.ts: agent: { processes: { engine: 'app/Desktop/Engine.ts' } }
 * const engine = spawnAgentProcess('engine', { ipc: message => receive(message) })
 * engine.send({ open: file })
 * ```
 */
export function spawnAgentProcess(name: string, options: AgentProcessOptions = {}): Bun.Subprocess {
  const registry = (globalThis as Record<symbol, unknown>)[REGISTRY] as AgentProcessRegistry | undefined
  if (!registry?.names.includes(name))
    throw new Error(`No agent process named "${name}". Add it to desktop.webview.agent.processes.`)
  return Bun.spawn(registry.command, {
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
    ...options,
    env: { ...(options.env ?? process.env), [AGENT_PROCESS_ENV]: name },
  })
}

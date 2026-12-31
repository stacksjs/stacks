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
/** Set when the parent and helper communicate over framed stdio (e.g. Home standalone runtime). */
export const AGENT_PROCESS_IPC_ENV = 'STACKS_AGENT_PROCESS_IPC'

const STDIO_IPC_PREFIX = '\x1e'

export type AgentProcessModules = Record<string, () => Promise<unknown>>

/** `Bun.spawn`'s options, `ipc` and `serialization` among them. */
export type AgentProcessOptions = Bun.SpawnOptions.OptionsObject<Bun.SpawnOptions.Writable, Bun.SpawnOptions.Readable, Bun.SpawnOptions.Readable>

interface AgentProcessRegistry {
  names: string[]
  command: string[]
}

// On globalThis: in development the entry and the app's own code can load two copies of this module.
const REGISTRY = Symbol.for('stacks.desktop.agentProcesses')

/** True when executing inside a Home standalone runtime (`home` / `home-app`). */
export function isHomeAgentRuntime(scope: Record<string, unknown> = globalThis as Record<string, unknown>): boolean {
  return typeof scope.__home_require === 'function' || typeof scope.__zigjs_require === 'function'
}

/** How to start this program again: a compiled app by itself, a script by its runtime and file. */
export function selfCommand(options: { execPath?: string, execArgv?: string[], main?: string } = {}): string[] {
  const { execPath = process.execPath, execArgv = process.execArgv, main = Bun.main } = options
  // Where Bun or Home keeps modules inside a packaged executable, on Unix and on Windows.
  const compiled = main === 'home:standalone' || /^(?:\/\$bunfs\/|[a-z]:[\\/]~BUN[\\/])/i.test(main)
  return compiled ? [execPath] : [execPath, ...execArgv, main]
}

function attachStdioIpcChild(): void {
  if (typeof process.send === 'function')
    return

  ;(process as { send?: (message: unknown) => boolean }).send = (message: unknown): boolean => {
    process.stdout.write(`${STDIO_IPC_PREFIX}${JSON.stringify(message)}\n`)
    return true
  }

  let buffer = ''
  const decoder = new TextDecoder()
  let disconnected = false
  const emitDisconnect = (): void => {
    if (disconnected) return

    disconnected = true
    ;(process as unknown as { emit: (event: string) => boolean }).emit('disconnect')
  }

  process.stdin.on('data', (chunk: string | Uint8Array) => {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    let pos = 0
    let nl: number

    while ((nl = buffer.indexOf('\n', pos)) !== -1) {
      const line = buffer.slice(pos, nl)
      pos = nl + 1
      if (!line) continue

      try {
        ;(process as unknown as { emit: (event: string, ...args: unknown[]) => boolean }).emit('message', JSON.parse(line))
      }
      catch {}
    }

    if (pos > 0)
      buffer = buffer.slice(pos)
  })
  process.stdin.on('end', emitDisconnect)
  process.stdin.on('close', emitDisconnect)
  process.stdin.resume()
}

/**
 * Called first by the generated entrypoint. In a helper process it runs the
 * helper and answers `true`, and nothing else of the app may start. In the app
 * itself it records what `spawnAgentProcess` can start and answers `false`.
 */
export async function enterAgentProcess(modules: AgentProcessModules, env: Record<string, string | undefined> = process.env): Promise<boolean> {
  const name = env[AGENT_PROCESS_ENV]
  const stdioIpc = env[AGENT_PROCESS_IPC_ENV] === 'stdio'

  if (!name) {
    const registry: AgentProcessRegistry = { names: Object.keys(modules), command: selfCommand() }
    ;(globalThis as Record<symbol, unknown>)[REGISTRY] = registry
    return false
  }
  // Whatever the helper starts is not a helper too.
  delete env[AGENT_PROCESS_ENV]
  delete env[AGENT_PROCESS_IPC_ENV]
  if (!Object.hasOwn(modules, name)) throw new Error(`This app has no process named "${name}". It has: ${Object.keys(modules).join(', ') || 'none'}.`)

  const loaded = await modules[name]!() as { default?: unknown }
  if (typeof loaded.default !== 'function') throw new TypeError(`The module of the "${name}" process needs a default export that is a function.`)

  if (stdioIpc) attachStdioIpcChild()
  await loaded.default()
  return true
}

function spawnWithStdioIpc(command: string[], name: string, options: AgentProcessOptions): Bun.Subprocess {
  const { ipc, serialization: _serialization, ...rest } = options
  const env = { ...(rest.env ?? process.env), [AGENT_PROCESS_ENV]: name, [AGENT_PROCESS_IPC_ENV]: 'stdio' }
  const child = Bun.spawn(command, {
    ...rest,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: rest.stderr ?? 'inherit',
    env,
  })

  const stdinSink = child.stdin as { write?: (data: string) => unknown, flush?: () => unknown, end?: () => unknown } | undefined
  ;(child as unknown as { send: (message: unknown) => void }).send = (message: unknown): void => {
    stdinSink?.write?.(`${JSON.stringify(message)}\n`)
    stdinSink?.flush?.()
  }
  ;(child as unknown as { disconnect: () => void }).disconnect = (): void => {
    stdinSink?.end?.()
  }

  const stdout = child.stdout

  if (stdout && typeof (stdout as ReadableStream<Uint8Array>).getReader === 'function' && typeof ipc === 'function') {
    void (async () => {
      const reader = (stdout as ReadableStream<Uint8Array>).getReader()
      const decoder = new TextDecoder()
      let buffer = ''

      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break

          buffer += decoder.decode(value, { stream: true })
          let pos = 0
          let nl: number

          while ((nl = buffer.indexOf('\n', pos)) !== -1) {
            const line = buffer.slice(pos, nl)
            pos = nl + 1

            if (line.startsWith(STDIO_IPC_PREFIX)) {
              try {
                ipc(JSON.parse(line.slice(STDIO_IPC_PREFIX.length)), child)
              }
              catch {}
            }
            else if (line.length > 0) {
              process.stdout.write(`${line}\n`)
            }
          }

          if (pos > 0)
            buffer = buffer.slice(pos)
        }
      }
      catch {}
      finally {
        try { reader.releaseLock() }
        catch {}
      }
    })()
  }

  return child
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

  const scope = globalThis as { __home_bun_spawn_ipc?: boolean }
  if (typeof options.ipc === 'function' && isHomeAgentRuntime() && !scope.__home_bun_spawn_ipc)
    return spawnWithStdioIpc(registry.command, name, options)

  return Bun.spawn(registry.command, {
    stdin: 'ignore',
    stdout: 'inherit',
    stderr: 'inherit',
    ...options,
    env: { ...(options.env ?? process.env), [AGENT_PROCESS_ENV]: name },
  })
}

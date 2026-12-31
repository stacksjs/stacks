import { join } from 'node:path'
import process from 'node:process'

const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024
const KILL_ESCALATION_MS = 2_000

export interface BoundedBuddyOptions {
  timeoutMs?: number
  maxOutputBytes?: number
  cwd?: string
  env?: Record<string, string | undefined>
}

export interface BoundedBuddyResult {
  stdout: string
  stderr: string
  exitCode: number
  timedOut: boolean
}

function killProcessTree(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 0)
    return

  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal)
      return
    }
    catch {
      // Fall back to direct PID if not a process group leader.
    }
  }

  try {
    process.kill(pid, signal)
  }
  catch {
    // Already exited.
  }
}

async function readBoundedStream(stream: ReadableStream<Uint8Array> | number | undefined, maxBytes: number): Promise<string> {
  if (!stream || typeof stream === 'number')
    return ''

  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  let truncated = false

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done)
        break
      if (!value)
        continue

      if (bytes < maxBytes) {
        const remaining = maxBytes - bytes
        const chunk = value.byteLength <= remaining ? value : value.subarray(0, remaining)
        text += decoder.decode(chunk, { stream: true })
        bytes += chunk.byteLength
        if (value.byteLength > remaining)
          truncated = true
      }
      else {
        truncated = true
      }
    }

    text += decoder.decode()
    if (truncated)
      text += '\n[output truncated]'
    return text
  }
  catch {
    return text
  }
  finally {
    try {
      reader.releaseLock()
    }
    catch { /* already released */ }
  }
}

/**
 * Spawn `./buddy ...args` in its own process group with bounded output capture
 * and `SIGTERM` → `SIGKILL` timeout escalation so orphaned child `bun` processes
 * never leak RAM or hang dashboard requests.
 */
export async function runBoundedBuddy(args: string[], options: BoundedBuddyOptions = {}): Promise<BoundedBuddyResult> {
  const cwd = options.cwd ?? process.cwd()
  const timeoutMs = options.timeoutMs ?? 60_000
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES

  const child = Bun.spawn([join(cwd, 'buddy'), ...args], {
    cwd,
    env: { ...process.env, NO_COLOR: '1', ...options.env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    detached: process.platform !== 'win32',
  })

  let timedOut = false
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const timer = setTimeout(() => {
    timedOut = true
    killProcessTree(child.pid, 'SIGTERM')
    killTimer = setTimeout(() => killProcessTree(child.pid, 'SIGKILL'), KILL_ESCALATION_MS)
    killTimer.unref?.()
  }, timeoutMs)
  timer.unref?.()

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      readBoundedStream(child.stdout, maxOutputBytes),
      readBoundedStream(child.stderr, maxOutputBytes),
      child.exited,
    ])
    return { stdout, stderr, exitCode, timedOut }
  }
  finally {
    clearTimeout(timer)
    if (killTimer)
      clearTimeout(killTimer)
    // Unconditionally reap the entire process group so surviving grandchildren are never orphaned.
    killProcessTree(child.pid, 'SIGKILL')
  }
}

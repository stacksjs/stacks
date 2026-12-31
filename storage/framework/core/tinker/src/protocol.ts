import type {
  TinkerCacheInspection,
  TinkerCompletionItem,
  TinkerDriverInfo,
  TinkerExplainResult,
  TinkerFeatureFlag,
  TinkerFrame,
  TinkerModelSummary,
  TinkerPanel,
  TinkerQueueStatus,
  TinkerRouteInfo,
  TinkerSession,
  TinkerSessionInfo,
  TinkerSessionOptions,
  TinkerTableSchema,
} from './session'
import { writeSync } from 'node:fs'
import { createTinkerSession } from './session'

/**
 * The wire format a tinker session speaks over a pipe.
 *
 * One process, one session, driven by whoever holds its stdin: a desktop app
 * on the same machine, or the far end of `ssh -T`, `docker exec -i` or
 * `kubectl exec -i`. Requests come in as one JSON object per line. Frames go
 * out as one JSON object per line, each line starting with the record
 * separator (0x1E).
 *
 * The marker is what keeps the stream readable when something writes to file
 * descriptor 1 behind the session's back (a native addon, a child process that
 * inherited stdio). A reader treats a line that starts with the marker as a
 * frame and anything else as stray output, instead of failing to parse it.
 */

export const FRAME_MARKER = '\x1E'

export type TinkerRequest =
  | { op: 'eval', id?: string, code: string, settle?: boolean, sandbox?: boolean, readOnly?: boolean }
  | { op: 'ping', id?: string }
  | { op: 'models', id?: string }
  | { op: 'driver', id?: string, reload?: boolean }
  | { op: 'panels', id?: string }
  | { op: 'routes', id?: string }
  | { op: 'schema', id?: string, table?: string }
  | { op: 'config', id?: string, section?: string }
  | { op: 'complete', id?: string, code: string, cursor?: number }
  | { op: 'reset', id?: string }
  | { op: 'sql', id?: string, query: string, params?: unknown[], sandbox?: boolean, readOnly?: boolean }
  | { op: 'explain', id?: string, query: string, params?: unknown[] }
  | { op: 'queue', id?: string, limit?: number }
  | { op: 'cache', id?: string, key?: string, prefix?: string, limit?: number }
  | { op: 'features', id?: string }
  | { op: 'cancel', id?: string }
  | { op: 'exit', force?: boolean }

export type TinkerRequestOp = TinkerRequest['op']

export type TinkerWireFrame =
  | TinkerFrame
  | { type: 'ready', session: TinkerSessionInfo, protocol: number }
  | { type: 'pong', id?: string }
  | { type: 'models', id?: string, models: TinkerModelSummary[] }
  | { type: 'driver', id?: string, driver: TinkerDriverInfo | null }
  | { type: 'panels', id?: string, panels: TinkerPanel[] }
  | { type: 'routes', id?: string, routes: TinkerRouteInfo[] }
  | { type: 'schema', id?: string, tables: TinkerTableSchema[] }
  | { type: 'config', id?: string, config: unknown }
  | { type: 'completions', id?: string, items: TinkerCompletionItem[] }
  | { type: 'reset', id?: string, ok: true }
  | { type: 'sql', id?: string, rows: Record<string, unknown>[], columns: string[], durationMs: number, sandboxed?: boolean, rolledBack?: boolean, readOnly?: boolean }
  | ({ type: 'explain', id?: string } & TinkerExplainResult)
  | { type: 'queue', id?: string, status: TinkerQueueStatus }
  | { type: 'cache', id?: string, result: TinkerCacheInspection }
  | { type: 'features', id?: string, features: TinkerFeatureFlag[] }
  | { type: 'cancelled', id?: string, aborted?: boolean }
  | { type: 'protocol-error', id?: string, message: string }

export type TinkerWireFrameType = TinkerWireFrame['type']

export type TinkerFrameChunk =
  | { frame: TinkerWireFrame, stray?: undefined }
  | { stray: string, frame?: undefined }

/** Bumped when a frame changes shape in a way an older reader would misread. */
export const PROTOCOL_VERSION = 3

export function encodeFrame(frame: TinkerWireFrame): string {
  return `${FRAME_MARKER}${JSON.stringify(frame)}\n`
}

/**
 * Split a chunk of a session's output into frames and stray text.
 *
 * Feed it chunks as they arrive. A trailing partial line is held until the
 * rest of it comes.
 */
export function createFrameReader(): {
  push: (chunk: string) => TinkerFrameChunk[]
  flush: () => TinkerFrameChunk[]
} {
  let pending = ''
  const read = (line: string): TinkerFrameChunk => {
    if (line.startsWith(FRAME_MARKER)) {
      try {
        const parsed = JSON.parse(line.slice(FRAME_MARKER.length)) as unknown
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof (parsed as { type?: unknown }).type === 'string')
          return { frame: parsed as TinkerWireFrame }
      }
      catch {
        return { stray: line }
      }
    }

    return { stray: line }
  }
  return {
    push(chunk) {
      pending += chunk
      const lines = pending.split('\n')
      pending = lines.pop() ?? ''
      return lines.map(read)
    },
    flush() {
      if (!pending)
        return []

      const rest = pending
      pending = ''
      return [read(rest)]
    },
  }
}

export interface ServeOptions extends Omit<TinkerSessionOptions, 'onFrame'> {
  /** Where requests come from. Default: this process's stdin. */
  input?: AsyncIterable<Uint8Array | string>
  /** Where frames go. Default: file descriptor 1, written directly. */
  write?: (text: string) => void
  /**
   * Evaluate this and exit, instead of reading requests. The one-shot form a
   * remote transport uses when it does not keep the pipe open.
   */
  once?: string
}

/**
 * Run a session that answers requests until its input closes or it is told to
 * exit. Resolves with whether every evaluation succeeded.
 */
function writeAllFd(fd: number, text: string): void {
  const buf = Buffer.from(text, 'utf8')
  let offset = 0
  let retries = 0

  while (offset < buf.length) {
    try {
      const written = writeSync(fd, buf.subarray(offset))
      if (written <= 0)
        throw new Error('stdout pipe closed while writing frame')

      offset += written
      retries = 0
    }
    catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === 'EINTR')
        continue

      if ((code === 'EAGAIN' || code === 'EWOULDBLOCK') && retries < 250) {
        retries++
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(20, retries * 2))
        continue
      }

      throw error
    }
  }
}

export async function serveTinker(options: ServeOptions = {}): Promise<{ ok: boolean, session: TinkerSession }> {
  // Frames bypass process.stdout, which the session patches to capture the
  // snippet's own output. Writing through it would feed frames back into
  // the capture.
  const { input, write: writeOption, once, ...sessionOptions } = options
  const write = writeOption ?? ((text: string) => {
    writeAllFd(1, text)
  })
  const send = (frame: TinkerWireFrame): void => write(encodeFrame(frame))
  const session = await createTinkerSession({ ...sessionOptions, onFrame: send })
  send({ type: 'ready', session: session.info, protocol: PROTOCOL_VERSION })

  let ok = true
  let stopped = false

  if (once !== undefined) {
    const evaluation = await session.evaluate(once)
    return { ok: evaluation.ok, session }
  }

  const decoder = new TextDecoder()
  let buffered = ''
  const source = input ?? (Bun.stdin.stream() as unknown as AsyncIterable<Uint8Array>)
  const pendingWork = new Set<Promise<void>>()
  let workTail: Promise<void> = Promise.resolve()

  const enqueueWork = (task: () => Promise<void> | void): void => {
    const prev = workTail
    let queued!: Promise<void>
    queued = prev
      .catch(() => {})
      .then(task)
      .finally(() => {
        pendingWork.delete(queued)
      })
    workTail = queued
    pendingWork.add(queued)
  }

  const drainPending = async (deadlineMs?: number): Promise<boolean> => {
    if (pendingWork.size === 0) return true

    if (deadlineMs === undefined) {
      while (pendingWork.size > 0)
        await Promise.all([...pendingWork])
      return true
    }

    const deadline = Date.now() + deadlineMs

    while (pendingWork.size > 0) {
      const remaining = deadline - Date.now()
      if (remaining <= 0)
        return false

      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.all([...pendingWork]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remaining)
          timer.unref?.()
        }),
      ])
      if (timer)
        clearTimeout(timer)
    }

    return true
  }

  const withId = (id?: string): { id?: string } => (id ? { id } : {})

  const handle = async (line: string): Promise<boolean> => {
    if (!line.trim())
      return true

    let request: TinkerRequest

    try {
      request = JSON.parse(line) as TinkerRequest
    }
    catch {
      send({ type: 'protocol-error', message: 'request is not valid JSON' })
      return true
    }

    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      send({ type: 'protocol-error', message: 'request must be a JSON object' })
      return true
    }

    if (request.op === 'exit') {
      if (request.force) {
        session.cancel()
        await drainPending(500)
        return false
      }
      // Allow a brief grace window for fast pipelined evals sent right before `exit`,
      // then cancel any hanging evaluation and enforce a hard 500ms total deadline
      // so an uncancellable Promise can never spin forever.
      if (pendingWork.size > 0) {
        const drainedGracefully = await drainPending(150)

        if (!drainedGracefully && pendingWork.size > 0) {
          session.cancel()
          await drainPending(350)
        }
      }

      return false
    }

    if (request.op === 'ping') {
      send({ type: 'pong', ...withId(request.id) })
      return true
    }

    if (request.op === 'cancel') {
      const aborted = session.cancel(request.id)
      if (!aborted)
        send({ type: 'cancelled', ...withId(request.id), aborted: false })
      return true
    }

    if (request.op === 'eval' && typeof request.code === 'string') {
      // Serialize all state-touching ops in strict FIFO order while keeping
      // `ping`, `cancel`, and `exit` immediate in the stdin reader loop.
      const code = request.code
      const evalOpts = {
        id: request.id,
        ...(typeof request.settle === 'boolean' ? { settle: request.settle } : {}),
        ...(request.sandbox === true ? { sandbox: true } : {}),
        ...(request.readOnly === true ? { readOnly: true } : {}),
      }
      enqueueWork(async () => {
        const evaluation = await session.evaluate(code, evalOpts)
        if (!evaluation.ok)
          ok = false
      })
      return true
    }

    // Queue all remaining ops onto the same FIFO `workTail` so pipelined
    // `eval -> reset -> eval` preserves exact arrival order AND a slow SQL/schema
    // query never deadlocks `ping`, `cancel`, or `exit`.
    enqueueWork(async () => {
      if (request.op === 'models') {
        send({ type: 'models', ...withId(request.id), models: session.models() })
        return
      }

      if (request.op === 'driver') {
        try {
          const driver = await session.loadDriver({ reload: request.reload === true })
          send({ type: 'driver', ...withId(request.id), driver })
        }
        catch (error) {
          send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
        }

        return
      }

      if (request.op === 'panels') {
        try {
          const panels = await session.panels()
          send({ type: 'panels', ...withId(request.id), panels })
        }
        catch (error) {
          send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
        }

        return
      }

      if (request.op === 'routes') {
        try {
          const routes = await session.routes()
          send({ type: 'routes', ...withId(request.id), routes })
        }
        catch (error) {
          send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
        }

        return
      }

      if (request.op === 'schema') {
        try {
          const tables = await session.schema(request.table)
          send({ type: 'schema', ...withId(request.id), tables })
        }
        catch (error) {
          send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
        }

        return
      }

      if (request.op === 'config') {
        try {
          const config = await session.config(request.section)
          send({ type: 'config', ...withId(request.id), config })
        }
        catch (error) {
          send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
        }

        return
      }

      if (request.op === 'complete' && typeof request.code === 'string') {
        const items: TinkerCompletionItem[] = session.complete(request.code, request.cursor)
        send({ type: 'completions', ...withId(request.id), items })
        return
      }

      if (request.op === 'reset') {
        session.reset()
        send({ type: 'reset', ...withId(request.id), ok: true })
        return
      }

      if (request.op === 'sql' && typeof request.query === 'string') {
        try {
          const result = await session.sql(request.query, request.params, {
            ...(request.sandbox === true ? { sandbox: true } : {}),
            ...(request.readOnly === true ? { readOnly: true } : {}),
          })
          send({ type: 'sql', ...withId(request.id), ...result })
        }
        catch (error) {
          send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
        }

        return
      }

      if (request.op === 'explain' && typeof request.query === 'string') {
        try {
          const result = await session.explain(request.query, request.params)
          send({ type: 'explain', ...withId(request.id), ...result })
        }
        catch (error) {
          send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
        }

        return
      }

      if (request.op === 'queue') {
        try {
          const status = await session.queue(request.limit)
          send({ type: 'queue', ...withId(request.id), status })
        }
        catch (error) {
          send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
        }

        return
      }

      if (request.op === 'cache') {
        try {
          const result = await session.cache({
            ...(typeof request.key === 'string' ? { key: request.key } : {}),
            ...(typeof request.prefix === 'string' ? { prefix: request.prefix } : {}),
            ...(typeof request.limit === 'number' ? { limit: request.limit } : {}),
          })
          send({ type: 'cache', ...withId(request.id), result })
        }
        catch (error) {
          send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
        }

        return
      }

      if (request.op === 'features') {
        try {
          const features = await session.features()
          send({ type: 'features', ...withId(request.id), features })
        }
        catch (error) {
          send({ type: 'protocol-error', ...withId(request.id), message: error instanceof Error ? error.message : String(error) })
        }

        return
      }

      const reqId = typeof (request as { id?: unknown }).id === 'string' ? (request as { id: string }).id : undefined
      send({ type: 'protocol-error', ...withId(reqId), message: `unknown request: ${String((request as { op?: unknown }).op)}` })
    })

    return true
  }

  outer: for await (const chunk of source) {
    buffered += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    let newline = buffered.indexOf('\n')
    while (newline !== -1) {
      const line = buffered.slice(0, newline)
      buffered = buffered.slice(newline + 1)

      if (!(await handle(line))) {
        stopped = true
        break outer
      }

      newline = buffered.indexOf('\n')
    }
  }
  buffered += decoder.decode()
  if (!stopped && buffered.trim())
    await handle(buffered)

  await drainPending()
  return { ok, session }
}

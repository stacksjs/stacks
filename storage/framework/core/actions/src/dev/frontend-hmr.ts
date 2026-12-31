import { dirname } from 'node:path'
import process from 'node:process'

export const devRuntimeSource: RegExp = /\.(?:[cm]?[jt]s|[jt]sx|json)$/i

export interface WorkerHmrRetirement {
  signal: AbortSignal
  trackServer: (listener: Pick<Bun.Server<unknown>, 'closeIdleConnections'> | undefined) => void
}

export function createWorkerHmrRetirement(messageType: 'stacks:dashboard-hmr-reconnect' | 'stacks:dev-hmr-reconnect'): WorkerHmrRetirement {
  const retirement = new AbortController()
  let server: Pick<Bun.Server<unknown>, 'closeIdleConnections'> | undefined
  process.on('message', (message) => {
    if (message && typeof message === 'object' && 'type' in message && message.type === messageType) {
      // The browser must fetch its replacement fragment through the public
      // listener, without reusing an idle socket to this worker.
      server?.closeIdleConnections?.()
      retirement.abort()
    }
  })
  return {
    signal: retirement.signal,
    trackServer(listener: Pick<Bun.Server<unknown>, 'closeIdleConnections'> | undefined): void {
      server ??= listener
    },
  }
}

/**
 * Attach the serving worker's identity to STX's event stream. EventSource
 * sends the last ID when it reconnects. A new worker can then ask the loaded
 * STX client for the same fragment refresh it uses for a template edit.
 */
export function frontendHmrResponse(request: Request, response: Response, worker: string, retirement?: AbortSignal): Response | undefined {
  if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')
    || new URL(request.url).pathname !== '/_stx/hmr')
    return

  const id = `stacks-worker:${worker}`
  const previous = request.headers.get('last-event-id')
  const handoff = previous?.startsWith('stacks-worker:') && previous !== id
  const MAX_PENDING_BYTES = 1_048_576
  let pending = ''
  let opening = true
  const decoded = response.body.pipeThrough(new TextDecoderStream())
  let closeEvents: (() => void) | undefined
  let closed = false
  const events = new TransformStream<string, string>({
    start(controller) {
      // Close the browser stream and cancel STX's upstream subscription.
      closeEvents = () => {
        if (closed)
          return

        closed = true

        try {
          controller.terminate()
        }
        catch {}
      }
    },
    transform(chunk, controller) {
      pending += chunk

      if (pending.length > MAX_PENDING_BYTES) {
        pending = pending.slice(-MAX_PENDING_BYTES)
      }

      let match: RegExpExecArray | null

      while ((match = /\r?\n\r?\n/.exec(pending)) !== null) {
        const boundary = match.index
        const sepLen = match[0].length
        const event = refreshEvent(pending.slice(0, boundary).replace(/\r\n/g, '\n'), opening && Boolean(handoff))
        // Set the ID on the opening event only. Later STX events retain it.
        controller.enqueue((opening ? `retry: 250\nid: ${id}\n` : '') + event + '\n\n')
        opening = false
        pending = pending.slice(boundary + sepLen)
      }
    },
    flush(controller) {
      if (pending)
        controller.enqueue(pending)
    },
  })
  const headers = new Headers(response.headers)

  if (retirement) {
    // Reconnect through the public listener once the replacement is ready.
    // The old worker's ordinary requests have their own drain deadline.
    headers.set('connection', 'close')
    const disconnect = () => closeEvents?.()
    retirement.addEventListener('abort', disconnect, { once: true })
    if (retirement.aborted)
      disconnect()
    void decoded.pipeTo(events.writable).catch(() => {}).finally(() => retirement.removeEventListener('abort', disconnect))
  }
  else {
    decoded.pipeThrough(events)
  }

  headers.delete('content-length')
  return new Response(events.readable.pipeThrough(new TextEncoderStream()), { headers, status: response.status, statusText: response.statusText })
}

function refreshEvent(frame: string, handoff: boolean): string {
  if (!frame.startsWith('data:'))
    return frame

  try {
    const event = JSON.parse(frame.slice('data:'.length))
    // STX can see a code edit in the views tree before Buddy finishes the
    // handoff. That notification should use the in-place refresh as well.
    if ((handoff && event.type === 'connected')
      || (event.type === 'reload' && typeof event.file === 'string' && devRuntimeSource.test(event.file)))
      return 'data: ' + JSON.stringify({ ...event, type: 'fragment' })
  }
  catch { /* Keep protocol messages we do not recognize. */ }
  return frame
}

/** Keep the fragment ABI stable across process swaps with the same STX runtime. */
export function frontendBuildId(entry: string, session: string, overrides?: { serve?: string, stx?: string }): string {
  let from = dirname(entry)
  const runtime: string[] = []

  for (const [name, override] of [
    ['bun-plugin-stx/serve', overrides?.serve],
    ['@stacksjs/stx', overrides?.stx],
    ['stx-router'],
  ] as const) {
    try {
      const path = override?.trim() || Bun.resolveSync(name, from)
      const file = Bun.file(path)
      runtime.push(`${path}:${file.size}:${file.lastModified}`)
      from = dirname(path)
    }
    catch { /* Custom frontend entries may use another runtime. */ }
  }

  return `${session}-${Bun.hash(runtime.join('\n')).toString(36)}`
}

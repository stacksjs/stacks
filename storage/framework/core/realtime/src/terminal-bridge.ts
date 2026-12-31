import type { Server, SocketHandler } from 'bun'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { emit } from './emit'
import { getServer } from './server-instance'

export type TerminalSnapshotFormat = 'vt' | 'html' | 'plain' | 'runs'

export type TerminalRun = [string, string | number | null, string | number | null, number, string?]

export interface TerminalRunsRow {
  w: boolean
  r: TerminalRun[]
}

export interface TerminalCursor {
  x: number
  y: number
  visible: boolean
  style?: 'block' | 'bar' | 'underline'
  blink?: boolean
}

export interface TerminalSessionMeta {
  id: string
  name: string
  hostId?: string
  cols: number
  rows: number
  cursor: TerminalCursor
  alt_screen: boolean
  bracketed_paste: boolean
  mouse_tracking?: boolean
  focus_reporting?: boolean
  pinned?: boolean
  alive: boolean
  exit_code: number | null
  clients: number
  seq: number
  cwd: string
  title: string
  foreground_cmd?: string
  group?: string
  tab_id?: string
  restart_cmd?: string
  agent_state: 'none' | 'idle' | 'working' | 'done' | 'blocked' | 'error'
  agent_app: string
  agent_progress: number | null
  progress_state: 'none' | 'set' | 'error' | 'indeterminate' | 'pause'
  progress: number | null
  prompt_phase: 'unknown' | 'prompt' | 'input' | 'running' | 'done'
  total_rows?: number
  scrollback_rows?: number
  bell_count?: number
  last_exit_code?: number | null
  uptime_sec?: number
  idle_sec?: number
}

export interface TerminalUiPromptItem {
  id: string
  label: string
  detail?: string
}

export interface TerminalUiPromptEvent {
  type: 'ui_prompt'
  prompt_id: string
  kind: 'input' | 'pick'
  title: string
  placeholder: string
  default_value: string
  confirm_label: string
  session_id: string
  items: TerminalUiPromptItem[]
}

export interface TerminalDaemonHealth {
  pid: number
  uptime_sec: number
  sessions: number
  clients: number
  max_sessions: number
  total_scrollback_rows?: number
  frames_sent?: number
  frames_deduped?: number
  auth_failures?: number
  mdns_active?: boolean
  version: string
}

export type TerminalMouseAction = 'press' | 'release' | 'wheel_up' | 'wheel_down'

export interface TerminalMouseEvent {
  action: TerminalMouseAction
  button?: number
  col?: number
  row?: number
}

export interface TerminalSearchMatch {
  line: number
  text: string
}

export type TerminalEvent =
  | { type: 'snapshot', id: string, format: TerminalSnapshotFormat, seq: number, data?: string, lines?: Array<string | TerminalRunsRow>, session: TerminalSessionMeta }
  | { type: 'patch', id: string, format?: TerminalSnapshotFormat, seq: number, total: number, patches: Array<[number, string | TerminalRunsRow]>, session: TerminalSessionMeta }
  | { type: 'scrollback', id: string, format: 'runs', offset: number, total_rows: number, lines: TerminalRunsRow[] }
  | { type: 'up_to_date', id: string, seq: number, session: TerminalSessionMeta }
  | { type: 'frame', id: string, format: TerminalSnapshotFormat, seq: number, data: string, session: TerminalSessionMeta }
  | { type: 'output', id: string, seq: number, data: string }
  | { type: 'meta', id: string, session: TerminalSessionMeta }
  | { type: 'sessions', sessions: TerminalSessionMeta[] }
  | { type: 'killed', id: string }
  | { type: 'notification', id: string, title: string, body: string }
  | { type: 'clipboard', id: string, text: string }
  | { type: 'bell', id: string, count: number }
  | { type: 'exit', id: string, exit_code: number }
  | TerminalUiPromptEvent
  | { type: 'error', message: string }

export interface DenBridgeOptions {
  /** Unix socket path for `dend` (defaults to `$DEN_DAEMON_SOCK`, `$XDG_RUNTIME_DIR/den/dend.sock`, or `/tmp/den-$UID/dend.sock`). */
  socketPath?: string
  /** Optional TCP host (`host:port` takes precedence when `host` is set). */
  host?: string
  /** Optional TCP port when `host` is set (default `7878`). */
  port?: number
  /** Auth token (`DEN_SERVE_TOKEN`) for authenticated TCP or protected Unix sockets. */
  token?: string
  /** Request timeout in milliseconds (default `5000`). */
  timeoutMs?: number
}

export interface CreateSessionOptions {
  name?: string
  cmd?: string
  cwd?: string
  shell?: string
  group?: string
  tab_id?: string
  restart_cmd?: string
  cols?: number
  rows?: number
  env?: Record<string, string>
}

export interface AttachOptions {
  format?: TerminalSnapshotFormat
  unwrap?: boolean
  /** Enable row-level HTML diff/patch streaming (`snapshot.lines` + `patch.patches`). */
  diff?: boolean
  cols?: number
  rows?: number
  resize?: boolean
  /** When set, `dend` sends a lightweight `up_to_date` ack if `pane.seq === sinceSeq`. */
  sinceSeq?: number
  /** When true, also mirrors events to Stacks realtime channels (`private-terminal.{id}`, `private-terminals`). */
  broadcast?: boolean
  onEvent: (event: TerminalEvent) => void
  onClose?: () => void
  onError?: (err: Error) => void
}

export interface TerminalKeyMods {
  ctrl?: boolean
  alt?: boolean
  shift?: boolean
  super?: boolean
}

export interface TerminalAttachment {
  sendInput: (data: string | Uint8Array, opts?: { paste?: boolean }) => void
  sendKey: (key: string, mods?: TerminalKeyMods) => void
  sendFocus: (focused: boolean) => void
  sendMouse: (event: TerminalMouseEvent) => void
  resize: (cols: number, rows: number) => void
  detach: () => void
}

export function resolveDefaultDenSocketPath(): string {
  if (process.env.DEN_DAEMON_SOCK) return process.env.DEN_DAEMON_SOCK
  if (process.env.XDG_RUNTIME_DIR) return `${process.env.XDG_RUNTIME_DIR}/den/dend.sock`

  const uid = typeof process.getuid === 'function' ? process.getuid() : 501
  return `/tmp/den-${uid}/dend.sock`
}

export function decodeBase64Utf8(b64: string): string {
  return Buffer.from(b64, 'base64').toString('utf8')
}

export function encodeBase64(data: string | Uint8Array): string {
  return typeof data === 'string'
    ? Buffer.from(data, 'utf8').toString('base64')
    : Buffer.from(data).toString('base64')
}

interface BridgeSocket {
  write: (data: Uint8Array) => number
  end: () => void
}

/** What a socket would not take yet, oldest first, and whether to close it after. */
interface SocketBacklog {
  bytes: Buffer[]
  ending: boolean
}

const socketBacklogs = new WeakMap<BridgeSocket, SocketBacklog>()

/**
 * Bun's `write` takes what the kernel buffer has room for and returns how much
 * that was. The rest is ours to send on `drain`: dropping it cut a large paste
 * short, and ran the next command into the end of the cut line.
 */
function flushSocket(socket: BridgeSocket): void {
  const backlog = socketBacklogs.get(socket)
  if (!backlog) return

  while (backlog.bytes.length > 0) {
    const next = backlog.bytes[0]!
    const written = Math.max(0, socket.write(next))

    if (written < next.length) {
      backlog.bytes[0] = next.subarray(written)
      return
    }

    backlog.bytes.shift()
  }

  socketBacklogs.delete(socket)
  if (backlog.ending) socket.end()
}

function writeJsonLine(socket: BridgeSocket, payload: Record<string, unknown>): void {
  const backlog = socketBacklogs.get(socket)
  const line = Buffer.from(`${JSON.stringify(payload)}\n`)

  if (backlog) {
    // `drain` sends these, in the order they were written.
    backlog.bytes.push(line)
    return
  }

  socketBacklogs.set(socket, { bytes: [line], ending: false })
  flushSocket(socket)
}

/** Close a socket once everything written to it has gone out. */
function endSocket(socket: BridgeSocket): void {
  const backlog = socketBacklogs.get(socket)
  if (backlog) backlog.ending = true
  else socket.end()
}

/** UTF-8 read in chunks that can end inside a character. */
function createChunkDecoder(): (chunk: Uint8Array) => string {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
  return chunk => decoder.decode(chunk, { stream: true })
}

/**
 * Lightweight, zero-dependency bridge from Stacks/Bun to `dend` (Den's persistent
 * PTY + `libghostty-vt` session daemon).
 */
export class DenTerminalBridge {
  private readonly explicitSocketPath?: string
  private readonly host?: string
  private readonly port: number
  private readonly explicitToken?: string
  private readonly timeoutMs: number

  // Persistent multiplexed control connection (reused across keystrokes & API calls)
  private ctrlSock: BridgeSocket | null = null
  private ctrlKey = ''
  private ctrlBuffer = ''
  private ctrlAuthed = false
  private ctrlConnecting: Promise<void> | null = null
  private dropNextPongs = 0
  private nextReqId = 1
  private ctrlQueue: Array<{
    reqId: number
    resolve: (v: Record<string, unknown>) => void
    reject: (e: Error) => void
    timer: ReturnType<typeof setTimeout>
    pairedWithFireAndForget?: boolean
  }> = []

  constructor(options: DenBridgeOptions = {}) {
    this.explicitSocketPath = options.socketPath
    this.host = options.host
    this.port = options.port ?? 7878
    this.explicitToken = options.token
    this.timeoutMs = options.timeoutMs ?? 5000
  }

  private get socketPath(): string {
    return this.explicitSocketPath || resolveDefaultDenSocketPath()
  }

  private get token(): string {
    return this.explicitToken ?? process.env.DEN_SERVE_TOKEN ?? ''
  }

  private connectionKey(): string {
    return this.host ? `tcp:${this.host}:${this.port}:${this.token}` : `unix:${this.socketPath}:${this.token}`
  }

  private resetControlSocket(err?: Error): void {
    const sock = this.ctrlSock
    this.ctrlSock = null
    this.ctrlAuthed = false
    this.ctrlBuffer = ''
    this.ctrlKey = ''
    this.dropNextPongs = 0
    try { sock?.end() } catch {}

    if (this.ctrlQueue.length > 0) {
      const pending = this.ctrlQueue.splice(0, this.ctrlQueue.length)
      const failure = err || new Error('dend control connection closed')

      for (const item of pending) {
        clearTimeout(item.timer)
        item.reject(failure)
      }
    }
  }

  private connectSocket(handlers: SocketHandler<undefined>): Promise<unknown> {
    const socket: SocketHandler<undefined> = { ...handlers, drain: flushSocket }
    return this.host
      ? Bun.connect({ hostname: this.host, port: this.port, socket })
      : Bun.connect({ unix: this.socketPath, socket })
  }

  private async ensureControlSocket(): Promise<BridgeSocket> {
    const key = this.connectionKey()
    if (this.ctrlSock && this.ctrlAuthed && this.ctrlKey === key) {
      return this.ctrlSock
    }

    if (this.ctrlSock && this.ctrlKey !== key) {
      this.resetControlSocket(new Error('dend target changed'))
    }

    if (this.ctrlConnecting) {
      await this.ctrlConnecting
      if (this.ctrlSock && this.ctrlAuthed && this.ctrlKey === key) return this.ctrlSock
    }

    const token = this.token
    const decode = createChunkDecoder()

    this.ctrlConnecting = new Promise<void>((resolve, reject) => {
      let settled = false
      const settle = (err?: Error): void => {
        if (settled) return

        settled = true
        clearTimeout(openTimer)

        if (err) {
          this.resetControlSocket(err)
          reject(err)
        }
        else {
          resolve()
        }
      }

      const openTimer = setTimeout(() => {
        settle(new Error(`dend connect timed out after ${this.timeoutMs}ms`))
      }, this.timeoutMs)

      void this.connectSocket({
        open: (s) => {
          this.ctrlSock = s
          this.ctrlKey = key
          this.ctrlBuffer = ''

          if (token) {
            this.ctrlAuthed = false
            writeJsonLine(s, { op: 'auth', token })
          }
          else {
            this.ctrlAuthed = true
            settle()
          }
        },
        data: (_s, chunk) => {
            this.ctrlBuffer += decode(chunk)
            let nl = this.ctrlBuffer.indexOf('\n')

            while (nl !== -1) {
              const line = this.ctrlBuffer.slice(0, nl).trim()
              this.ctrlBuffer = this.ctrlBuffer.slice(nl + 1)

              if (line.length > 0) {
                try {
                  const msg = JSON.parse(line) as Record<string, unknown>

                  if (!this.ctrlAuthed) {
                    if (msg.type === 'auth_ok') {
                      this.ctrlAuthed = true
                      settle()
                    }
                    else {
                      settle(new Error(String(msg.message || 'dend authentication failed')))
                      return
                    }
                  }
                  else {
                    // Ignore unsolicited broadcasts on the shared control socket
                    if (msg.type === 'meta' || msg.type === 'exit' || msg.type === 'notification' || msg.type === 'clipboard' || msg.type === 'bell') {
                      nl = this.ctrlBuffer.indexOf('\n')
                      continue
                    }

                    if (msg.type === 'pong' && this.dropNextPongs > 0) {
                      this.dropNextPongs -= 1
                      nl = this.ctrlBuffer.indexOf('\n')
                      continue
                    }

                    const msgReqId = typeof msg.req_id === 'number' ? msg.req_id : null
                    let nextIdx = msgReqId !== null ? this.ctrlQueue.findIndex(item => item.reqId === msgReqId) : -1
                    if (nextIdx === -1 && this.ctrlQueue.length > 0) nextIdx = 0
                    const next = nextIdx >= 0 ? this.ctrlQueue.splice(nextIdx, 1)[0] : undefined

                    if (next) {
                      clearTimeout(next.timer)

                      if (msg.type === 'error') {
                        if (next.pairedWithFireAndForget && msgReqId === null) this.dropNextPongs += 1
                        next.reject(new Error(String(msg.message || 'dend error')))
                      }
                      else {
                        next.resolve(msg)
                      }
                    }
                  }
                }
                catch (e) {
                  const err = e instanceof Error ? e : new Error('invalid JSON from dend')
                  if (!settled) settle(err)
                  else this.resetControlSocket(err)
                  return
                }
              }

              nl = this.ctrlBuffer.indexOf('\n')
            }
          },
          error: (_s, err) => {
            const e = err instanceof Error ? err : new Error(String(err))
            if (!settled) settle(e)
            else this.resetControlSocket(e)
          },
          connectError: (_s, err) => {
            const e = err instanceof Error ? err : new Error(String(err))
            settle(e)
          },
          close: () => {
            if (!settled) settle(new Error('dend connection closed before ready'))
            else this.resetControlSocket(new Error('dend connection closed'))
          },
      }).catch((err) => {
        settle(err instanceof Error ? err : new Error(String(err)))
      })
    }).finally(() => {
      this.ctrlConnecting = null
    })

    await this.ctrlConnecting
    if (!this.ctrlSock) throw new Error('dend control socket unavailable')

    return this.ctrlSock
  }

  /** Close any cached persistent control connection cleanly. */
  close(): void {
    this.resetControlSocket()
  }

  private async request<T extends Record<string, unknown>>(
    payload: Record<string, unknown>,
    opts: { pairedWithFireAndForget?: boolean } = {},
  ): Promise<T> {
    const sock = await this.ensureControlSocket()
    const reqId = this.nextReqId++

    return await new Promise<T>((resolve, reject) => {
      const entry = {
        reqId,
        resolve: (v: Record<string, unknown>) => resolve(v as T),
        reject,
        pairedWithFireAndForget: opts.pairedWithFireAndForget,
        timer: setTimeout(() => {
          const idx = this.ctrlQueue.indexOf(entry)
          if (idx >= 0) this.ctrlQueue.splice(idx, 1)
          this.resetControlSocket(new Error(`dend request timed out after ${this.timeoutMs}ms`))
        }, this.timeoutMs),
      }
      this.ctrlQueue.push(entry)

      try {
        writeJsonLine(sock, { ...payload, req_id: reqId })
      }
      catch (err) {
        const idx = this.ctrlQueue.indexOf(entry)
        if (idx >= 0) this.ctrlQueue.splice(idx, 1)
        clearTimeout(entry.timer)
        const e = err instanceof Error ? err : new Error(String(err))
        this.resetControlSocket(e)
        reject(e)
      }
    })
  }

  async ping(): Promise<boolean> {
    try {
      const res = await this.request<{ type: string }>({ op: 'ping' })
      return res.type === 'pong'
    }
    catch {
      return false
    }
  }

  async listSessions(): Promise<TerminalSessionMeta[]> {
    const res = await this.request<{ sessions: TerminalSessionMeta[] }>({ op: 'list' })
    return res.sessions ?? []
  }

  async getSession(id: string): Promise<TerminalSessionMeta> {
    const res = await this.request<{ session: TerminalSessionMeta }>({ op: 'get', id })

    return res.session
  }

  async createSession(opts: CreateSessionOptions = {}): Promise<TerminalSessionMeta> {
    const res = await this.request<{ session: TerminalSessionMeta }>({
      op: 'create',
      ...(opts.name ? { name: opts.name } : {}),
      ...(opts.cmd ? { cmd: opts.cmd } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      ...(opts.shell ? { shell: opts.shell } : {}),
      ...(opts.group ? { group: opts.group } : {}),
      ...(opts.tab_id ? { tab_id: opts.tab_id } : {}),
      ...(opts.restart_cmd ? { restart_cmd: opts.restart_cmd } : {}),
      ...(opts.env && Object.keys(opts.env).length > 0 ? { env: opts.env } : {}),
      cols: opts.cols ?? 120,
      rows: opts.rows ?? 36,
    })
    return res.session
  }

  async getScrollback(
    id: string,
    opts: { offset?: number, limit?: number } = {},
  ): Promise<{ id: string, offset: number, total_rows: number, lines: TerminalRunsRow[] }> {
    const res = await this.request<{ id?: string, offset?: number, total_rows?: number, lines?: TerminalRunsRow[] }>({
      op: 'scrollback',
      id,
      offset: Math.max(0, Math.round(opts.offset ?? 0)),
      limit: Math.max(1, Math.min(500, Math.round(opts.limit ?? 120))),
    })
    return {
      id: res.id ?? id,
      offset: res.offset ?? 0,
      total_rows: res.total_rows ?? 0,
      lines: res.lines ?? [],
    }
  }

  async setSessionMeta(
    id: string,
    meta: { group?: string, tab_id?: string, restart_cmd?: string },
  ): Promise<TerminalSessionMeta> {
    const res = await this.request<{ session: TerminalSessionMeta }>({
      op: 'set_meta',
      id,
      ...(meta.group !== undefined ? { group: meta.group } : {}),
      ...(meta.tab_id !== undefined ? { tab_id: meta.tab_id } : {}),
      ...(meta.restart_cmd !== undefined ? { restart_cmd: meta.restart_cmd } : {}),
    })
    return res.session
  }

  async replyUiPrompt(
    promptId: string,
    reply: { cancelled?: boolean, value?: string, item_id?: string },
  ): Promise<void> {
    await this.request<{ type: string }>({
      op: 'ui_reply',
      prompt_id: promptId,
      cancelled: reply.cancelled === true,
      ...(reply.value !== undefined ? { value: reply.value } : {}),
      ...(reply.item_id !== undefined ? { item_id: reply.item_id } : {}),
    })
  }

  async health(): Promise<TerminalDaemonHealth> {
    const res = (await this.request<Record<string, unknown>>({ op: 'health' })) as unknown as TerminalDaemonHealth & { type: string }

    return {
      pid: res.pid,
      uptime_sec: res.uptime_sec,
      sessions: res.sessions,
      clients: res.clients,
      max_sessions: res.max_sessions,
      total_scrollback_rows: res.total_scrollback_rows,
      frames_sent: res.frames_sent,
      frames_deduped: res.frames_deduped,
      auth_failures: res.auth_failures,
      mdns_active: res.mdns_active,
      version: res.version,
    }
  }

  async saveWorkspace(): Promise<{ path: string, count: number }> {
    const res = await this.request<{ path?: string, count?: number }>({ op: 'save_workspace' })

    return { path: res.path ?? '', count: res.count ?? 0 }
  }

  async restoreWorkspace(): Promise<{ count: number, sessions: TerminalSessionMeta[] }> {
    const res = await this.request<{ count?: number, sessions?: TerminalSessionMeta[] }>({ op: 'restore_workspace' })

    return { count: res.count ?? 0, sessions: res.sessions ?? [] }
  }

  async duplicateSession(id: string, name?: string): Promise<TerminalSessionMeta> {
    const res = await this.request<{ session: TerminalSessionMeta }>({
      op: 'duplicate',
      id,
      ...(name ? { name } : {}),
    })

    return res.session
  }

  async snapshot(
    id: string,
    opts: { format?: TerminalSnapshotFormat, unwrap?: boolean, lines?: number } = {},
  ): Promise<{ content: string, format: TerminalSnapshotFormat, seq: number, session: TerminalSessionMeta }> {
    const fmt = opts.format ?? 'html'
    const res = await this.request<{ data: string, format: TerminalSnapshotFormat, seq: number, session: TerminalSessionMeta }>({
      op: 'snapshot',
      id,
      format: fmt,
      unwrap: opts.unwrap ?? false,
      ...(typeof opts.lines === 'number' && opts.lines > 0 ? { lines: opts.lines } : {}),
    })
    return {
      content: decodeBase64Utf8(res.data || ''),
      format: res.format ?? fmt,
      seq: res.seq ?? 0,
      session: res.session,
    }
  }

  async sendInput(id: string, data: string | Uint8Array, opts: { paste?: boolean } = {}): Promise<void> {
    const sock = await this.ensureControlSocket()
    writeJsonLine(sock, {
      op: 'input',
      id,
      data: encodeBase64(data),
      ...(opts.paste ? { paste: true } : {}),
    })
    // Synchronize over the already-open persistent socket so any error surfaces cleanly.
    await this.request({ op: 'ping' }, { pairedWithFireAndForget: true })
  }

  async sendKey(id: string, key: string, mods: TerminalKeyMods = {}): Promise<void> {
    await this.request({
      op: 'key',
      id,
      key,
      ctrl: mods.ctrl === true,
      alt: mods.alt === true,
      shift: mods.shift === true,
      super: mods.super === true,
    })
  }

  async sendFocus(id: string, focused: boolean): Promise<void> {
    await this.request({ op: 'focus', id, focused })
  }

  async sendMouse(id: string, event: TerminalMouseEvent): Promise<void> {
    await this.request({
      op: 'mouse',
      id,
      action: event.action,
      button: event.button ?? 0,
      col: event.col ?? 1,
      row: event.row ?? 1,
    })
  }

  async setTheme(scheme: 'dark' | 'light', id?: string): Promise<void> {
    await this.request({ op: 'theme', scheme, ...(id ? { id } : {}) })
  }

  async resize(id: string, cols: number, rows: number): Promise<void> {
    const sock = await this.ensureControlSocket()
    writeJsonLine(sock, { op: 'resize', id, cols, rows })
    await this.request({ op: 'ping' }, { pairedWithFireAndForget: true })
  }

  async restartSession(id: string): Promise<TerminalSessionMeta> {
    const res = await this.request<{ session: TerminalSessionMeta }>({ op: 'restart', id })

    return res.session
  }

  async killSession(id: string, opts: { force?: boolean } = {}): Promise<void> {
    await this.request({ op: 'kill', id, ...(opts.force ? { force: true } : {}) })
  }

  async pruneSessions(): Promise<{ count: number, ids: string[] }> {
    const res = await this.request<{ count?: number, ids?: string[] }>({ op: 'prune' })

    return { count: res.count ?? 0, ids: res.ids ?? [] }
  }

  async pinSession(id: string, pinned?: boolean): Promise<TerminalSessionMeta> {
    const res = await this.request<{ session: TerminalSessionMeta }>({
      op: 'pin',
      id,
      ...(typeof pinned === 'boolean' ? { pinned } : {}),
    })

    return res.session
  }

  async renameSession(id: string, name: string): Promise<TerminalSessionMeta> {
    const res = await this.request<{ session: TerminalSessionMeta }>({ op: 'rename', id, name })

    return res.session
  }

  async signalSession(id: string, signal: 'INT' | 'TERM' | 'HUP' | 'TSTP' | 'CONT' = 'INT'): Promise<void> {
    await this.request({ op: 'signal', id, signal })
  }

  async searchSession(id: string, query: string, limit = 50, reverse = true): Promise<TerminalSearchMatch[]> {
    const res = await this.searchSessionFull(id, query, limit, reverse)

    return res.matches
  }

  async searchSessionFull(
    id: string,
    query: string,
    limit = 50,
    reverse = true,
  ): Promise<{ matches: TerminalSearchMatch[], total_matches: number }> {
    const res = await this.request<{ matches: TerminalSearchMatch[], total_matches?: number }>({
      op: 'search',
      id,
      query,
      limit,
      reverse,
    })
    const matches = res.matches ?? []

    return { matches, total_matches: res.total_matches ?? matches.length }
  }

  async clearSession(id: string, opts: { reset?: boolean } = {}): Promise<void> {
    await this.request({ op: 'clear', id, ...(opts.reset ? { reset: true } : {}) })
  }

  /**
   * Subscribe to global daemon lifecycle & notification events (`sessions`,
   * `meta`, `killed`, `notification`, `exit`) for instant zero-poll sidebar/dock sync.
   */
  async subscribeEvents(opts: {
    onEvent: (event: TerminalEvent) => void
    onClose?: () => void
    onError?: (err: Error) => void
  }): Promise<{ close: () => void }> {
    const decode = createChunkDecoder()
    let buffer = ''
    let authed = !this.token
    let sock: BridgeSocket | null = null

    await new Promise<void>((resolve, reject) => {
      let opened = false
      void this.connectSocket({
        open: (s) => {
          sock = s
          opened = true

          if (this.token) writeJsonLine(s, { op: 'auth', token: this.token })
          else writeJsonLine(s, { op: 'subscribe_events' })
          resolve()
        },
        data: (s, chunk) => {
            buffer += decode(chunk)
            let nl = buffer.indexOf('\n')

            while (nl !== -1) {
              const line = buffer.slice(0, nl).trim()
              buffer = buffer.slice(nl + 1)

              if (line.length > 0) {
                try {
                  const msg = JSON.parse(line) as Record<string, unknown>

                  if (!authed) {
                    if (msg.type === 'auth_ok') {
                      authed = true
                      writeJsonLine(s, { op: 'subscribe_events' })
                    }
                    else {
                      opts.onError?.(new Error(String(msg.message || 'dend auth failed')))
                      s.end()
                    }

                    nl = buffer.indexOf('\n')
                    continue
                  }

                  opts.onEvent(msg as unknown as TerminalEvent)
                }
                catch (e) {
                  opts.onError?.(e instanceof Error ? e : new Error('invalid JSON event from dend'))
                }
              }

              nl = buffer.indexOf('\n')
            }
          },
          error: (_s, err) => {
            const e = err instanceof Error ? err : new Error(String(err))

            if (!opened) reject(e)
            else opts.onError?.(e)
          },
          connectError: (_s, err) => {
            const e = err instanceof Error ? err : new Error(String(err))

            if (!opened) reject(e)
            else opts.onError?.(e)
          },
          close: () => {
            sock = null
            opts.onClose?.()
          },
      }).catch(reject)
    })

    return {
      close() {
        try { sock?.end() } catch {}
        sock = null
      },
    }
  }

  /**
   * Open a persistent streaming attachment to a `dend` session.
   * Receives the immediate `libghostty-vt` snapshot followed by live frames/output/meta.
   */
  async attach(id: string, opts: AttachOptions): Promise<TerminalAttachment> {
    const decode = createChunkDecoder()
    // Live output is cut wherever the PTY read ended. Frames and snapshots are whole.
    const decodeOutput = createChunkDecoder()
    let buffer = ''
    let authed = !this.token
    let sock: BridgeSocket | null = null

    const attachCmd: Record<string, unknown> = {
      op: 'attach',
      id,
      format: opts.format ?? 'html',
      unwrap: opts.unwrap ?? false,
      diff: opts.diff === true,
      resize: opts.resize ?? false,
      ...(typeof opts.sinceSeq === 'number' && opts.sinceSeq > 0 ? { since_seq: opts.sinceSeq } : {}),
      ...(opts.cols ? { cols: opts.cols } : {}),
      ...(opts.rows ? { rows: opts.rows } : {}),
    }

    await new Promise<void>((resolve, reject) => {
      let opened = false
      void this.connectSocket({
        open: (s) => {
          sock = s
          opened = true
          if (this.token) writeJsonLine(s, { op: 'auth', token: this.token })
          else writeJsonLine(s, attachCmd)
          resolve()
        },
        data: (s, chunk) => {
            buffer += decode(chunk)
            let nl = buffer.indexOf('\n')

            while (nl !== -1) {
              const line = buffer.slice(0, nl).trim()
              buffer = buffer.slice(nl + 1)

              if (line.length > 0) {
                try {
                  const msg = JSON.parse(line) as Record<string, unknown>

                  if (!authed) {
                    if (msg.type === 'auth_ok') {
                      authed = true
                      writeJsonLine(s, attachCmd)
                    }
                    else {
                      opts.onError?.(new Error(String(msg.message || 'dend auth failed')))
                      s.end()
                    }

                    nl = buffer.indexOf('\n')
                    continue
                  }

                  const ev = msg as unknown as TerminalEvent

                  if ((ev.type === 'snapshot' && typeof ev.data === 'string') || ev.type === 'frame' || ev.type === 'output') {
                    const text = ev.type === 'output'
                      ? decodeOutput(Buffer.from(ev.data || '', 'base64'))
                      : decodeBase64Utf8(ev.data || '')
                    const decoded: TerminalEvent = { ...ev, data: text } as TerminalEvent
                    opts.onEvent(decoded)

                    if (opts.broadcast && getServer()) {
                      emit(`terminal.${id}`, decoded.type, decoded, { private: true })
                    }
                  }
                  else {
                    opts.onEvent(ev)

                    if (opts.broadcast && getServer()) {
                      emit(`terminal.${id}`, ev.type, ev, { private: true })

                      if (ev.type === 'meta') {
                        emit('terminals', 'session-updated', ev.session, { private: true })
                      }
                    }
                  }
                }
                catch (e) {
                  opts.onError?.(e instanceof Error ? e : new Error('invalid JSON event from dend'))
                }
              }

              nl = buffer.indexOf('\n')
            }
          },
          error: (_s, err) => {
            const e = err instanceof Error ? err : new Error(String(err))
            if (!opened) reject(e)
            else opts.onError?.(e)
          },
          connectError: (_s, err) => {
            const e = err instanceof Error ? err : new Error(String(err))
            if (!opened) reject(e)
            else opts.onError?.(e)
          },
          close: () => {
            sock = null
            opts.onClose?.()
          },
      }).catch(reject)
    })

    return {
      sendInput(data, inputOpts) {
        if (!sock) return

        writeJsonLine(sock, {
          op: 'input',
          id,
          data: encodeBase64(data),
          ...(inputOpts?.paste ? { paste: true } : {}),
        })
      },
      sendKey(key, mods = {}) {
        if (!sock) return

        writeJsonLine(sock, {
          op: 'key',
          id,
          key,
          ctrl: mods.ctrl === true,
          alt: mods.alt === true,
          shift: mods.shift === true,
          super: mods.super === true,
        })
      },
      sendFocus(focused) {
        if (!sock) return

        writeJsonLine(sock, { op: 'focus', id, focused })
      },
      sendMouse(event) {
        if (!sock) return

        writeJsonLine(sock, {
          op: 'mouse',
          id,
          action: event.action,
          button: event.button ?? 0,
          col: event.col ?? 1,
          row: event.row ?? 1,
        })
      },
      resize(cols, rows) {
        if (!sock) return

        writeJsonLine(sock, { op: 'resize', id, cols, rows })
      },
      detach() {
        if (!sock) return

        try { writeJsonLine(sock, { op: 'detach', id }) } catch {}
        try { endSocket(sock) } catch {}
        sock = null
      },
    }
  }
}

export function createDenTerminalBridge(options?: DenBridgeOptions): DenTerminalBridge {
  return new DenTerminalBridge(options)
}

export interface DenHostConfig {
  id: string
  label: string
  kind: 'local' | 'tcp' | 'ssh' | 'bonjour' | 'tailscale'
  socketPath?: string
  host?: string
  port?: number
  token?: string
  sshTarget?: string
}

export interface DenHostStatus {
  id: string
  label: string
  kind: DenHostConfig['kind']
  connected: boolean
  sessionCount: number
  health?: TerminalDaemonHealth | null
  error?: string | null
}

/**
 * Multi-host pool of `DenTerminalBridge` instances (local Unix socket + remote
 * TCP/Tailscale/SSH-tunneled `dend` daemons) providing a unified session list.
 */
export class DenHostPool {
  private readonly hosts = new Map<string, { config: DenHostConfig, bridge: DenTerminalBridge }>()

  addHost(config: DenHostConfig): DenTerminalBridge {
    const existing = this.hosts.get(config.id)

    if (existing) {
      existing.bridge.close()
    }

    const bridge = new DenTerminalBridge({
      socketPath: config.socketPath,
      host: config.host,
      port: config.port,
      token: config.token,
    })
    this.hosts.set(config.id, { config, bridge })
    return bridge
  }

  removeHost(id: string): boolean {
    const entry = this.hosts.get(id)
    if (!entry) return false

    entry.bridge.close()
    return this.hosts.delete(id)
  }

  getBridge(id = 'local'): DenTerminalBridge | undefined {
    return this.hosts.get(id)?.bridge
  }

  listHostConfigs(): DenHostConfig[] {
    return [...this.hosts.values()].map(v => v.config)
  }

  async listAllSessions(): Promise<Array<TerminalSessionMeta & { hostId: string }>> {
    const results = await Promise.all(
      [...this.hosts.entries()].map(async ([hostId, { bridge }]) => {
        try {
          const sessions = await bridge.listSessions()
          return sessions.map(s => ({ ...s, hostId }))
        }
        catch {
          return []
        }
      }),
    )
    return results.flat()
  }

  async getStatuses(): Promise<DenHostStatus[]> {
    return Promise.all(
      [...this.hosts.entries()].map(async ([id, { config, bridge }]) => {
        try {
          const health = await bridge.health()
          return {
            id,
            label: config.label,
            kind: config.kind,
            connected: true,
            sessionCount: health.sessions,
            health,
            error: null,
          }
        }
        catch (err) {
          return {
            id,
            label: config.label,
            kind: config.kind,
            connected: false,
            sessionCount: 0,
            health: null,
            error: err instanceof Error ? err.message : String(err),
          }
        }
      }),
    )
  }

  dispose(): void {
    for (const { bridge } of this.hosts.values()) {
      bridge.close()
    }

    this.hosts.clear()
  }
}

export function createDenHostPool(): DenHostPool {
  return new DenHostPool()
}

export interface TerminalWsServerOptions {
  bridge?: DenTerminalBridge
  hostname?: string
  port?: number
  /** Optional auth token checked on `?token=` or `Authorization: Bearer ...` when set. */
  token?: string
  /** Optional TLS cert & key PEM paths or strings to serve native `wss://`. */
  tls?: { cert: string, key: string }
}

export interface WsClientData {
  sessionId: string
  format: TerminalSnapshotFormat
  unwrap: boolean
  diff: boolean
  sinceSeq?: number
  attachment?: TerminalAttachment
}

/**
 * Minimal, high-performance Bun WebSocket server that bridges browser / Craft
 * desktop & iOS clients directly to `dend` (`libghostty-vt` sessions).
 *
 * Connect to: `ws[s]://<host>:<port>/ws/terminal/<sessionId>?format=html&diff=1&token=<token>`
 */
export function createTerminalWebSocketServer(options: TerminalWsServerOptions = {}): Server<WsClientData> {
  const bridge = options.bridge ?? createDenTerminalBridge()
  const hostname = options.hostname ?? '127.0.0.1'
  const port = options.port ?? Number(process.env.DEN_WS_PORT || 6002)
  const expectedToken = options.token ?? process.env.DEN_SERVE_TOKEN ?? ''
  const certPath = options.tls?.cert || process.env.DEN_TLS_CERT || ''
  const keyPath = options.tls?.key || process.env.DEN_TLS_KEY || ''
  const tlsConfig = certPath && keyPath
    ? {
        cert: certPath.includes('-----BEGIN') ? certPath : Bun.file(certPath),
        key: keyPath.includes('-----BEGIN') ? keyPath : Bun.file(keyPath),
      }
    : undefined

  return Bun.serve<WsClientData>({
    hostname,
    port,
    ...(tlsConfig ? { tls: tlsConfig } : {}),
    fetch(req, server) {
      const url = new URL(req.url)

      if (expectedToken) {
        const authHeader = req.headers.get('authorization') || ''
        const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : ''
        const provided = url.searchParams.get('token') || bearer
        if (provided !== expectedToken) {
          return new Response('Unauthorized', { status: 401 })
        }
      }

      const match = /^\/ws\/terminal\/([^/]+)$/.exec(url.pathname)
      if (!match) {
        return new Response('Not Found', { status: 404 })
      }

      const rawFmt = url.searchParams.get('format') || 'html'
      const format: TerminalSnapshotFormat = rawFmt === 'vt' || rawFmt === 'plain' || rawFmt === 'runs' ? rawFmt : 'html'
      const unwrap = url.searchParams.get('unwrap') === '1' || url.searchParams.get('unwrap') === 'true'
      const diff = url.searchParams.get('diff') === '1' || url.searchParams.get('diff') === 'true'
      const sinceRaw = Number(url.searchParams.get('since') ?? 0)
      const sinceSeq = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.round(sinceRaw) : undefined

      const upgraded = server.upgrade(req, {
        data: {
          sessionId: decodeURIComponent(match[1]!),
          format,
          unwrap,
          diff,
          sinceSeq,
        },
      })
      return upgraded ? undefined : new Response('WebSocket upgrade failed', { status: 400 })
    },
    websocket: {
      idleTimeout: 120,
      sendPings: true,
      perMessageDeflate: true,
      maxPayloadLength: 1024 * 1024,
      async open(ws) {
        try {
          ws.data.attachment = await bridge.attach(ws.data.sessionId, {
            format: ws.data.format,
            unwrap: ws.data.unwrap,
            diff: ws.data.diff,
            sinceSeq: ws.data.sinceSeq,
            onEvent: (event) => {
              try { ws.send(JSON.stringify(event)) } catch {}
            },
            onClose: () => {
              try { ws.close(1000, 'daemon closed') } catch {}
            },
            onError: (err) => {
              try { ws.send(JSON.stringify({ type: 'error', message: err.message })) } catch {}
            },
          })
        }
        catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          ws.send(JSON.stringify({ type: 'error', message: msg }))
          ws.close(1011, 'attach failed')
        }
      },
      message(ws, message) {
        if (!ws.data.attachment) return

        if (typeof message !== 'string') {
          ws.data.attachment.sendInput(new Uint8Array(message))
          return
        }

        try {
          const parsed = JSON.parse(message) as Record<string, unknown>

          if (parsed.type === 'input' && typeof parsed.data === 'string') {
            ws.data.attachment.sendInput(parsed.data, { paste: parsed.paste === true })
          }
          else if (parsed.type === 'key' && typeof parsed.key === 'string') {
            ws.data.attachment.sendKey(parsed.key, {
              ctrl: parsed.ctrl === true,
              alt: parsed.alt === true,
              shift: parsed.shift === true,
              super: parsed.super === true,
            })
          }
          else if (parsed.type === 'focus' && typeof parsed.focused === 'boolean') {
            ws.data.attachment.sendFocus(parsed.focused)
          }
          else if (parsed.type === 'mouse' && typeof parsed.action === 'string') {
            const act = parsed.action === 'release' || parsed.action === 'wheel_up' || parsed.action === 'wheel_down'
              ? parsed.action
              : 'press'
            ws.data.attachment.sendMouse({
              action: act,
              button: typeof parsed.button === 'number' ? parsed.button : 0,
              col: typeof parsed.col === 'number' ? parsed.col : 1,
              row: typeof parsed.row === 'number' ? parsed.row : 1,
            })
          }
          else if (parsed.type === 'resize' && typeof parsed.cols === 'number' && typeof parsed.rows === 'number') {
            ws.data.attachment.resize(parsed.cols, parsed.rows)
          }
          else if (parsed.type === 'ping') {
            ws.send(JSON.stringify({ type: 'pong' }))
          }
        }
        catch {
          // Raw text fallback sends straight to PTY.
          ws.data.attachment.sendInput(message)
        }
      },
      close(ws) {
        ws.data.attachment?.detach()
        ws.data.attachment = undefined
      },
    },
  })
}

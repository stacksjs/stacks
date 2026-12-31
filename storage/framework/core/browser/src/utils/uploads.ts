/**
 * Sends a file in parts to an application's upload-session routes
 * (`createUploadSessions` in `@stacksjs/storage`), so a large upload survives
 * a dropped connection and fits under any gateway's body limit.
 *
 * Each part is its own request, retried on its own with a growing pause; a
 * part that arrived is never sent again. With `resumeKey`, the session's id
 * is remembered in the browser, so the same file picked again after a reload
 * or a crash continues where it stopped.
 *
 * The routes it speaks to, all under `endpoint`:
 *
 * - `POST   {endpoint}`                    `{ name, size, type, meta }` → the session
 * - `GET    {endpoint}/{id}`               → the session, with the parts received
 * - `PUT    {endpoint}/{id}/parts/{index}` the part's bytes
 * - `DELETE {endpoint}/{id}`               when cancelled
 *
 * It answers the session's id. Asking the server to join the parts and attach
 * the file to something is the application's own request, with that id.
 *
 * No dependencies and no globals beyond `fetch`: the transport is passed in,
 * so an application's authenticated fetch (cookies, a bearer token, a native
 * bridge) is the one used.
 */

export interface UploadSession {
  id: string
  size: number
  partBytes: number
  parts: number
  received: number[]
  complete?: boolean
}

export interface UploadProgress {
  /** Bytes the server has, plus what is on its way. */
  loaded: number
  total: number
}

export type UploadTransport = (path: string, init: RequestInit & { onUploadProgress?: (progress: UploadProgress) => void }) => Promise<Response>

export interface UploadInPartsOptions {
  /** The application's fetch. Default: `fetch` with the page's cookies. */
  transport?: UploadTransport
  /** Where the session routes live, such as `/uploads`. */
  endpoint: string
  /** The file's name, when `file` is a Blob without one. */
  name?: string
  /** Sent with `begin` and handed back to the application on completion. */
  meta?: Record<string, string>
  /** Parts on their way at once. Default 3. */
  concurrency?: number
  /** Tries per part after the first. Default 5. */
  retries?: number
  signal?: AbortSignal
  onProgress?: (progress: UploadProgress) => void
  /** Whether the transport reports `onUploadProgress` within a request, for progress smoother than one step a part. */
  transportReportsProgress?: boolean
  /**
   * Remember the session under this key and continue it next time: the
   * file's own identity (`uploadResumeKey(file)`), prefixed with what it is
   * for. Leave it out to always start afresh.
   */
  resumeKey?: string
  /** Where session ids are remembered. Default `localStorage`. */
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
  /** Milliseconds before the first retry; doubled each time, up to 15 s. Default 500. */
  retryDelay?: number
}

/** A refusal the server gave that sending again would not change. */
export class UploadRefused extends Error {
  constructor(message: string, readonly status: number, readonly body: unknown) {
    super(message)
    this.name = 'UploadRefused'
  }
}

/** A name for "this very file" that survives a reload: its name, size and last change. */
export function uploadResumeKey(file: Blob & { name?: string, lastModified?: number }, purpose = ''): string {
  return `upload:${purpose}:${file.name ?? ''}:${file.size}:${file.lastModified ?? ''}`
}

const defaultTransport: UploadTransport = (path, init) => fetch(path, { credentials: 'include', ...init })

function storageOf(options: Pick<UploadInPartsOptions, 'storage'>): Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null {
  if (options.storage !== undefined)
    return options.storage

  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  }
  catch {
    // Private browsing, or a frame without storage: no resuming, nothing else lost.
    return null
  }
}

function forgetSession(store: ReturnType<typeof storageOf>, key: string | undefined, id: string): void {
  try {
    if (key && store?.getItem(key) === id)
      store.removeItem(key)
  }
  catch {
    // The browser can withdraw access to storage while a request is in flight.
  }
}

const aborted = (signal?: AbortSignal): void => {
  if (signal?.aborted)
    throw signal.reason ?? new DOMException('The upload was cancelled.', 'AbortError')
}

const isAbort = (error: unknown): boolean => (error as { name?: string } | null)?.name === 'AbortError'

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (): void => {
      signal?.removeEventListener('abort', stop)
      resolve()
    }
    const timer = setTimeout(done, ms)
    const stop = (): void => {
      clearTimeout(timer)
      reject(signal!.reason ?? new DOMException('The upload was cancelled.', 'AbortError'))
    }
    signal?.addEventListener('abort', stop, { once: true })
  })
}

/** Whether a response is worth asking for again: the server or the line, not the request. */
const transient = (status: number): boolean => status === 408 || status === 425 || status === 429 || status >= 500

async function refusal(response: Response, fallback: string): Promise<UploadRefused> {
  const body = await response.json().catch(() => null) as { error?: unknown } | null
  return new UploadRefused(typeof body?.error === 'string' && body.error ? body.error : fallback, response.status, body)
}

/** How long a 429 or 503 asks to be left alone, in milliseconds, or 0. */
function retryAfter(response: Response): number {
  const seconds = Number(response.headers.get('retry-after'))
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 60) * 1000 : 0
}

/**
 * Uploads `file` in parts and answers its session id once every part is in.
 * Throws `UploadRefused` when the server will not take it, an `AbortError`
 * when cancelled (the session is then removed), and the last network error
 * when a part keeps failing; called again with the same `resumeKey`, it
 * carries on from the parts that made it.
 */
export async function uploadInParts(file: Blob, options: UploadInPartsOptions): Promise<UploadSession> {
  const transport = options.transport ?? defaultTransport
  const endpoint = options.endpoint.replace(/\/+$/, '')
  const retries = Number.isFinite(options.retries) ? Math.max(0, Math.floor(options.retries!)) : 5
  const delay = Number.isFinite(options.retryDelay) ? Math.max(1, options.retryDelay!) : 500
  const concurrency = Number.isFinite(options.concurrency) ? Math.max(1, Math.floor(options.concurrency!)) : 3
  const store = options.resumeKey ? storageOf(options) : null
  const signal = options.signal
  aborted(signal)

  /** One request, tried again while the failure is the line's or the server's. */
  async function attempt(send: () => Promise<Response>, requestSignal = signal): Promise<Response> {
    let last: unknown

    for (let tried = 0; tried <= retries; tried++) {
      aborted(requestSignal)
      let wait = Math.min(15_000, delay * 2 ** tried)

      try {
        const response = await send()
        if (!transient(response.status))
          return response

        last = await refusal(response, 'The upload could not be sent. Try again.')
        wait = Math.max(wait, retryAfter(response))
      }
      catch (error) {
        if (isAbort(error) || requestSignal?.aborted)
          throw error

        last = error
      }

      aborted(requestSignal)
      if (tried < retries)
        await pause(wait + Math.random() * wait * 0.25, requestSignal)
    }

    throw last
  }

  // Continue the session this file had, when the server still has it and it is this file's.
  let session: UploadSession | null = null
  let remembered: string | null = null

  try {
    if (options.resumeKey) remembered = store?.getItem(options.resumeKey) ?? null
  }
  catch {
    // A blocked store only disables resuming.
  }

  if (remembered && /^[a-f0-9]{32}$/.test(remembered)) {
    const response = await attempt(() => transport(`${endpoint}/${remembered}`, { method: 'GET', signal }))
    if (!response.ok && response.status !== 404 && response.status !== 410)
      throw await refusal(response, 'The upload could not be resumed.')

    const found = response.ok ? await response.json() as { upload?: UploadSession } | null : null
    if (found?.upload?.id === remembered && found.upload.size === file.size)
      session = found.upload
    else
      forgetSession(store, options.resumeKey, remembered)
  }

  if (!session) {
    const name = options.name ?? (file as { name?: string }).name ?? 'upload'
    const response = await attempt(() => transport(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ name, size: file.size, type: file.type || 'application/octet-stream', meta: options.meta ?? {} }),
      signal,
    }))
    if (!response.ok)
      throw await refusal(response, 'The upload could not be started.')

    session = ((await response.json().catch(() => null)) as { upload?: UploadSession } | null)?.upload ?? null
  }

  if (!session?.id || typeof session.id !== 'string' || session.size !== file.size
    || !Number.isSafeInteger(session.partBytes) || session.partBytes <= 0
    || session.parts !== Math.ceil(file.size / session.partBytes) || session.parts <= 0
    || !Array.isArray(session.received)) {
    throw new UploadRefused('The upload server returned an invalid session.', 502, null)
  }

  const { id, partBytes, parts } = session

  if (options.resumeKey && id !== remembered) {
    try {
      store?.setItem(options.resumeKey, id)
    }
    catch {
      // A full store must not strand an upload that already has a session.
    }
  }

  const have = new Set(session.received)
  const sizeOf = (index: number): number => Math.min(partBytes, file.size - index * partBytes)
  const flying = new Map<number, number>()
  let settled = 0

  for (const index of have) {
    if (Number.isInteger(index) && index >= 0 && index < parts)
      settled += sizeOf(index)
  }

  let reported = 0
  const report = (): void => {
    let loaded = settled
    for (const bytes of flying.values()) loaded += bytes
    // Never backwards: a part sent again starts from nothing, and a bar that retreats reads as a failure.
    reported = Math.max(reported, Math.min(loaded, file.size))
    options.onProgress?.({ loaded: reported, total: file.size })
  }
  report()

  const queue: number[] = []

  for (let index = 0; index < parts; index++) {
    if (!have.has(index))
      queue.push(index)
  }

  const partsController = new AbortController()
  const cancelParts = () => partsController.abort(signal?.reason)
  if (signal?.aborted) cancelParts()
  else signal?.addEventListener('abort', cancelParts, { once: true })

  async function sendPart(index: number): Promise<void> {
    const body = file.slice(index * partBytes, index * partBytes + sizeOf(index))
    const response = await attempt(() => {
      flying.set(index, 0)
      return transport(`${endpoint}/${id}/parts/${index}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body,
        signal: partsController.signal,
        ...(options.transportReportsProgress
          ? { onUploadProgress: (progress: UploadProgress) => { flying.set(index, Math.min(progress.loaded, sizeOf(index))); report() } }
          : {}),
      })
    }, partsController.signal).catch((error) => {
      flying.delete(index)
      throw error
    })

    aborted(partsController.signal)
    // Counted as arrived in the same step it stops being counted as on its way.
    flying.delete(index)

    if (!response.ok) {
      // The session is gone (expired, or removed): the next call starts a new one.
      if (response.status === 404)
        forgetSession(store, options.resumeKey, id)
      throw await refusal(response, 'The upload could not be sent. Try again.')
    }

    settled += sizeOf(index)
    report()
  }

  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, queue.length)) }, async () => {
    for (let index = queue.shift(); index !== undefined; index = queue.shift())
      await sendPart(index)
  })

  try {
    await Promise.all(workers)
    aborted(signal)
  }
  catch (error) {
    // Stop the other parts before answering; they would only fail one by one.
    queue.length = 0
    partsController.abort()
    await Promise.allSettled(workers)

    if (isAbort(error) || signal?.aborted) {
      // Cancelled on purpose: the server need not keep the parts, and the next pick starts clean.
      forgetSession(store, options.resumeKey, id)
      void transport(`${endpoint}/${id}`, { method: 'DELETE', keepalive: true }).catch(() => {})
    }

    throw error
  }
  finally {
    signal?.removeEventListener('abort', cancelParts)
  }

  return { ...session, received: Array.from({ length: parts }, (_, index) => index), complete: false }
}

/** Forgets a remembered session once the application has taken the upload, so the same file can be sent anew. */
export function forgetUpload(resumeKey: string, storage?: Pick<Storage, 'removeItem'> | null): void {
  try {
    (storage ?? (typeof localStorage === 'undefined' ? null : localStorage))?.removeItem(resumeKey)
  }
  catch {}
}

/** A file up to this size goes in one request: sending it in parts would only add round trips. */
export const DEFAULT_SINGLE_REQUEST_BYTES: number = 8 * 1024 * 1024

export interface SendUploadOptions extends Omit<UploadInPartsOptions, 'endpoint' | 'resumeKey' | 'storage'> {
  /** Where the session routes live. Default `/uploads`. */
  endpoint?: string
  /** The multipart field a file that goes whole is sent in. Default `file`. */
  field?: string
  /** The field the action reads an upload session's id from. Default `upload`. */
  sessionField?: string
  /** Form fields sent to the action with the file, or with the session that stands for it. Blobs are sent as files. */
  fields?: Record<string, string | Blob | undefined | null>
  /** A file up to this size goes in one request. Default 8 MiB, one part. */
  threshold?: number
  /** Where session ids are remembered. Default `localStorage`. */
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
  /** What the remembered session is for, so the same file sent to two places is two uploads. Default: the action's path. */
  purpose?: string
  /** Forget the remembered session after this status from the action (default: success, 404 and 422). */
  spent?: (status: number) => boolean
}

// A plain Blob has no stable identity across page loads. Keep its resumable
// session with this particular object so another same-sized file cannot claim it.
const blobSessions = new WeakMap<Blob, Map<string, string>>()

function blobStorage(file: Blob) {
  const items = blobSessions.get(file) ?? new Map<string, string>()
  blobSessions.set(file, items)
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, id: string) => { items.set(key, id) },
    removeItem: (key: string) => { items.delete(key) },
  }
}

const isBlob = (value: unknown): value is Blob => typeof Blob !== 'undefined' && value instanceof Blob

function appendField(body: FormData, name: string, value: string | Blob, fallbackName: string): void {
  if (!isBlob(value)) {
    body.append(name, value)
    return
  }

  const given = (value as { name?: unknown }).name
  if (typeof given === 'string' && given) body.append(name, value)
  else body.append(name, value, fallbackName)
}

/**
 * Sends a file to an action, the way that suits its size: a small one whole,
 * in one multipart request; a large one in parts through the upload session
 * routes (`uploadInParts`), then the action is posted the session's id in
 * place of the file. The same file sent again carries on from the parts that
 * arrived. For an unnamed Blob, retries must reuse the same object, since
 * its size alone cannot identify the content across reloads.
 * Answers the action's response; a refusal while sending parts is
 * answered as a response too, with the server's status and words, so a
 * caller reads every outcome the same way. Only a cancel or a network failure
 * that outlasts the retries throws.
 *
 * On the server, `receiveUpload` in `@stacksjs/storage` reads either.
 */
export async function sendUpload(path: string, file: unknown, options: SendUploadOptions = {}): Promise<Response> {
  aborted(options.signal)
  const transport = options.transport ?? defaultTransport
  const field = options.field ?? 'file'
  const fields = Object.entries(options.fields ?? {}).filter((entry): entry is [string, string | Blob] => entry[1] !== undefined && entry[1] !== null)
  const name = options.name ?? ((file as { name?: unknown } | null)?.name as string | undefined) ?? 'upload'
  const progress = options.onProgress

  if (!isBlob(file) || file.size <= (options.threshold ?? DEFAULT_SINGLE_REQUEST_BYTES)) {
    const body = new FormData()
    // A native host's FormData streams its own file object; a browser's takes the Blob, named.
    if (isBlob(file)) appendField(body, field, file, name)
    else body.append(field, file as Blob)
    for (const [key, value] of fields) appendField(body, key, value, `${key}.bin`)
    return transport(path, {
      method: 'POST',
      body,
      ...(options.signal ? { signal: options.signal } : {}),
      ...(progress ? { onUploadProgress: progress } : {}),
    })
  }

  const picked = file as Blob & { name?: string, lastModified?: number }
  const resumeKey = uploadResumeKey({ name: picked.name ?? name, size: file.size, lastModified: picked.lastModified ?? 0 } as Blob & { name: string, lastModified: number }, options.purpose ?? path)
  const storage = (!picked.name || picked.lastModified === undefined) && options.storage !== null ? blobStorage(file) : options.storage
  let session: UploadSession

  try {
    session = await uploadInParts(file, { ...options, storage, transport, endpoint: options.endpoint ?? '/uploads', name, resumeKey })
  }
  catch (cause) {
    if (cause instanceof UploadRefused)
      return Response.json(cause.body && typeof cause.body === 'object' ? cause.body : { error: cause.message }, { status: cause.status })

    throw cause
  }

  const body = new FormData()
  body.append(options.sessionField ?? 'upload', session.id)
  for (const [key, value] of fields) appendField(body, key, value, `${key}.bin`)
  const response = await transport(path, { method: 'POST', body, ...(options.signal ? { signal: options.signal } : {}) })
  const spent = options.spent ?? (status => status < 300 || status === 404 || status === 422)
  // Taken, or refused for what it is: either way the session is done with, and the same file sent again starts anew.
  if (spent(response.status)) forgetSession(storageOf({ storage }), resumeKey, session.id)
  return response
}


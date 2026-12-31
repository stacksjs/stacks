/**
 * Direct-upload composable (stacksjs/stacks#1856 Stage 6).
 *
 * Pairs with `Storage.disk('s3').presignedUploadUrl(...)` on the
 * server: the browser hits a small "presign" endpoint, gets a
 * presigned PUT URL back, and uploads bytes directly to S3 (or any
 * S3-compatible backend) without round-tripping through the app
 * server. The app server only sees the final `{ url, path }` once the
 * upload resolves — large file payloads never pass through it.
 *
 * @example
 * ```ts
 * // In a dashboard page's `<script client>`:
 * import { useDirectUpload } from '../../functions/uploads'
 *
 * const { upload, progress, error, isUploading, reset } = useDirectUpload({
 *   presignEndpoint: '/api/me/avatar/presign',
 * })
 *
 * async function onFileChange(e) {
 *   const file = e.target.files?.[0]
 *   if (!file) return
 *   const result = await upload(file)
 *   if (result) {
 *     // persist `result.path` against the user record via a normal
 *     // POST to your own action — this composable does NOT touch
 *     // your DB; it only handles the browser-to-S3 leg.
 *     await fetch('/api/me/avatar', {
 *       method: 'POST',
 *       body: JSON.stringify({ path: result.path }),
 *     })
 *   }
 * }
 * ```
 *
 * Why not use `fetch()`? `XMLHttpRequest` is still the only way to get
 * upload progress events in the browser. `fetch()`'s streams API
 * lacks an `upload.onprogress` equivalent across the major engines as
 * of this writing.
 */

import { withCsrfHeader } from '@stacksjs/browser/composables/csrf'
import { state } from '@stacksjs/stx'
import { useAuth } from './auth'

export interface PresignResponse {
  /** The presigned URL the browser PUTs to. */
  url: string
  /** Storage path the file lands at (persist this alongside the user record). */
  path: string
  /** Stable storage key (mirrors `path` when no prefix is configured). */
  key?: string
  /** MIME type the URL was signed against. The PUT must match exactly. */
  contentType: string
  /** Advisory size cap. Not enforced by S3 on a presigned PUT — see server-side note. */
  maxBytes?: number
  /** True when the URL targets the malware-scan staging prefix (stacksjs/stacks#3326). */
  pending?: boolean
}

/** What a confirm endpoint returns: `Storage.confirmUpload(path)` as JSON. */
export interface ConfirmResponse {
  status: 'pending' | 'clean' | 'rejected' | 'missing'
  path?: string
  url?: string
}

export interface DirectUploadResult {
  /** Storage path of the uploaded file. Persist this. */
  path: string
  /** Echoed back from the presign response for caller convenience. */
  key?: string
  /** Stored MIME type. */
  contentType: string
  /** The final URL, set once a confirm endpoint promoted the upload. */
  url?: string
}

export interface UseDirectUploadOptions {
  /**
   * Endpoint that returns a {@link PresignResponse}. Called with
   * `POST { contentType, size, filename }` so the server can pick the
   * right disk + filename + maxBytes for the file.
   */
  presignEndpoint: string

  /**
   * Optional progress callback. Receives a percentage `0..100`.
   * Use this when you want side-effects beyond the `progress` signal
   * (e.g. analytics events).
   */
  onProgress?: (percent: number) => void

  /**
   * Optional bearer token override. Defaults to the value from
   * `useAuth().getToken()` so the presign endpoint sees the same auth
   * the rest of the dashboard uses.
   */
  authToken?: string

  /**
   * Endpoint that runs `Storage.confirmUpload(path)` and returns its result.
   * Called with `POST { path }` after the PUT. While malware scanning is on,
   * a presigned upload lands under a staging prefix and is unusable until
   * this promotes it, so set it whenever the presign response is `pending`.
   * A `rejected` upload fails with a neutral error.
   */
  confirmEndpoint?: string
}

export interface UseDirectUploadHandle {
  /** Trigger the upload. Returns the storage path on success, `null` on failure. */
  upload: (file: File) => Promise<DirectUploadResult | null>
  /** Upload progress as a 0..100 percentage. */
  progress: () => number
  /** True while the upload is in-flight. */
  isUploading: () => boolean
  /** Last error message, or `null` if the most recent upload succeeded. */
  error: () => string | null
  /** Reset progress + error state to their initial values. */
  reset: () => void
  /** Cancel an in-flight presign, direct PUT, or confirm request. */
  abort: () => void
}

const DIRECT_UPLOAD_TIMEOUT_MS = 5 * 60_000

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

async function extractErrorMessage(res: Response, fallback: string): Promise<string> {
  const contentType = res.headers.get('content-type') || ''

  if (contentType.includes('application/json')) {
    try {
      const parsed = await res.json() as { error?: unknown, message?: unknown }
      const message = typeof parsed.error === 'string'
        ? parsed.error
        : typeof parsed.message === 'string'
          ? parsed.message
          : ''
      if (message.trim()) return message.trim()
    }
    catch {
      // Fall through to status text
    }
  }

  return fallback
}

export function useDirectUpload(options: UseDirectUploadOptions): UseDirectUploadHandle {
  const progress = state(0)
  const isUploading = state(false)
  const error = state<string | null>(null)
  let activeXhr: XMLHttpRequest | null = null
  let activeAbort: AbortController | null = null
  let uploadSeq = 0

  function cancel(report: boolean): void {
    if (!activeAbort) return
    // Invalidate queued callbacks before notifying either transport.
    uploadSeq += 1
    const controller = activeAbort
    const xhr = activeXhr
    activeAbort = null
    activeXhr = null

    if (report) {
      error.set('Upload cancelled.')
      isUploading.set(false)
    }

    controller.abort()
    xhr?.abort()
  }

  function reset(): void {
    cancel(false)
    progress.set(0)
    isUploading.set(false)
    error.set(null)
  }

  function jsonHeaders(): Record<string, string> {
    const token = options.authToken ?? useAuth().getToken()
    const headers: Record<string, string> = {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
    }
    if (token) headers.Authorization = `Bearer ${token}`
    return withCsrfHeader(headers)
  }

  async function confirm(path: string, signal: AbortSignal): Promise<ConfirmResponse> {
    const res = await fetch(options.confirmEndpoint as string, {
      method: 'POST',
      credentials: 'same-origin',
      headers: jsonHeaders(),
      body: JSON.stringify({ path }),
      signal,
    })

    if (!res.ok) {
      const reason = await extractErrorMessage(res, res.statusText || 'confirm failed')
      throw new Error(`Confirm failed (${res.status}): ${reason}`)
    }

    const data = await res.json() as ConfirmResponse | null
    if (!data || (data.status === 'clean' && (!hasText(data.path) || (data.url !== undefined && !hasText(data.url))))) {
      throw new Error('Invalid confirmation response.')
    }

    return data
  }

  async function presign(file: File, signal: AbortSignal): Promise<PresignResponse> {
    const headers = jsonHeaders()

    const res = await fetch(options.presignEndpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers,
      body: JSON.stringify({
        contentType: file.type || 'application/octet-stream',
        size: file.size,
        filename: file.name,
      }),
      signal,
    })

    if (!res.ok) {
      const reason = await extractErrorMessage(res, res.statusText || 'presign failed')
      throw new Error(`Presign failed (${res.status}): ${reason}`)
    }

    const data = await res.json() as PresignResponse | null
    if (!data || !hasText(data.url) || !hasText(data.path) || !hasText(data.contentType)
      || (data.key !== undefined && !hasText(data.key))
      || (data.pending !== undefined && typeof data.pending !== 'boolean')
      || (data.maxBytes !== undefined && (!Number.isSafeInteger(data.maxBytes) || data.maxBytes < 0))) {
      throw new Error('Invalid presign response.')
    }

    return data
  }

  /**
   * PUT the file straight to the storage backend. Uses XHR so we can
   * surface progress - `fetch()` lacks a portable upload-progress API.
   */
  function uploadDirect(file: File, presigned: PresignResponse, seq: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest()
      activeXhr = xhr
      xhr.open('PUT', presigned.url, true)
      xhr.timeout = DIRECT_UPLOAD_TIMEOUT_MS
      xhr.setRequestHeader('Content-Type', presigned.contentType)

      function reportProgress(percent: number): void {
        progress.set(percent)

        try {
          options.onProgress?.(percent)
        }
        catch {
          // Optional observers cannot change the storage result.
        }
      }

      xhr.upload.onprogress = (event) => {
        if (seq !== uploadSeq || activeXhr !== xhr || !event.lengthComputable || event.total <= 0) return

        const percent = Math.floor((event.loaded / event.total) * 100)
        // Reserve completion for a successful PUT, even when all bytes were sent.
        if (percent > progress() && percent < 100) reportProgress(percent)
      }

      xhr.onload = () => {
        if (activeXhr !== xhr) return

        activeXhr = null

        if (xhr.status >= 200 && xhr.status < 300) {
          if (seq === uploadSeq) reportProgress(100)
          resolve()
        }
        else {
          reject(new Error(`Direct upload failed: HTTP ${xhr.status} ${xhr.statusText}`))
        }
      }

      xhr.onerror = () => {
        if (activeXhr === xhr) activeXhr = null
        reject(new Error('Direct upload failed: network error'))
      }

      xhr.ontimeout = () => {
        if (activeXhr === xhr) activeXhr = null
        reject(new Error('Direct upload timed out'))
      }

      xhr.onabort = () => {
        if (activeXhr === xhr) activeXhr = null
        reject(new Error('Direct upload aborted'))
      }

      xhr.send(file)
    })
  }

  async function upload(file: File): Promise<DirectUploadResult | null> {
    cancel(false)
    const seq = ++uploadSeq
    const controller = new AbortController()
    activeAbort = controller
    // A transport may not dispatch an abort event once its response has arrived.
    const cancelled = new Promise<never>((_, reject) => {
      controller.signal.onabort = () => reject(controller.signal.reason)
    })
    progress.set(0)
    error.set(null)
    isUploading.set(true)

    try {
      const presigned = await Promise.race([presign(file, controller.signal), cancelled])
      if (seq !== uploadSeq) return null

      // Advisory client-side size check. The server can't actually
      // enforce maxBytes on a simple presigned PUT (see the server-
      // side comment in `S3StorageAdapter.presignedUploadUrl`), so
      // this catches honest mistakes here rather than letting them
      // upload a 100MB file just to discover the policy later.
      if (presigned.maxBytes !== undefined && file.size > presigned.maxBytes) {
        throw new Error(`File too large: ${file.size} bytes exceeds the ${presigned.maxBytes}-byte cap.`)
      }

      await Promise.race([uploadDirect(file, presigned, seq), cancelled])
      if (seq !== uploadSeq) return null

      if (options.confirmEndpoint && presigned.pending !== false) {
        const confirmed = await Promise.race([confirm(presigned.path, controller.signal), cancelled])
        if (seq !== uploadSeq) return null
        if (confirmed.status === 'rejected') throw new Error('The file was rejected by the malware scanner.')
        if (confirmed.status !== 'clean' || !confirmed.path) throw new Error('The file could not be checked yet. Try again shortly.')

        return { path: confirmed.path, url: confirmed.url, key: presigned.key, contentType: presigned.contentType }
      }

      return {
        path: presigned.path,
        key: presigned.key,
        contentType: presigned.contentType,
      }
    }
    catch (e) {
      if (seq === uploadSeq) {
        const isAbort = e instanceof Error && (e.name === 'AbortError' || e.message === 'Direct upload aborted')
        error.set(isAbort ? 'Upload cancelled.' : (e instanceof Error ? e.message : String(e)))
      }

      return null
    }
    finally {
      controller.signal.onabort = null

      if (activeAbort === controller) {
        activeAbort = null
        activeXhr = null
      }

      if (seq === uploadSeq) isUploading.set(false)
    }
  }

  return {
    upload,
    progress: () => progress(),
    isUploading: () => isUploading(),
    error: () => error(),
    reset,
    abort: () => cancel(true),
  }
}

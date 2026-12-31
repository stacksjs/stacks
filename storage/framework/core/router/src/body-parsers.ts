/**
 * Streaming/bounded, urlencoded, and multipart request body parsers.
 *
 * Extracted from `stacks-router.ts` and loaded lazily on first use so
 * JSON-only API servers never parse multipart/form/stream helpers at startup.
 */

import type { EnhancedRequest } from '@stacksjs/bun-router/runtime'
import './request-augmentation'

const UTF8_DECODER = new TextDecoder()
let httpErrorModule: typeof import('@stacksjs/error-handling/http-error') | undefined

async function loadHttpError(): Promise<typeof import('@stacksjs/error-handling/http-error')> {
  return httpErrorModule ??= await import('@stacksjs/error-handling/http-error')
}

export function addFormValue(body: Record<string, unknown>, key: string, value: unknown): void {
  if (!Object.hasOwn(body, key))
    body[key] = value
  else if (Array.isArray(body[key]))
    (body[key] as unknown[]).push(value)
  else
    body[key] = [body[key], value]
}

export async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const declaredLength = request.headers.get('content-length')

  if (declaredLength) {
    const parsedLength = Number(declaredLength)

    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      const { HttpError } = await loadHttpError()
      throw new HttpError(413, 'Payload Too Large')
    }
  }

  const stream = request.body

  if (!stream || typeof stream.getReader !== 'function') {
    const buf = new Uint8Array(await request.arrayBuffer())

    if (buf.byteLength > maxBytes) {
      const { HttpError } = await loadHttpError()
      throw new HttpError(413, 'Payload Too Large')
    }

    return buf
  }

  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue

      total += value.byteLength

      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        const { HttpError } = await loadHttpError()
        throw new HttpError(413, 'Payload Too Large')
      }

      chunks.push(value)
    }
  }
  finally {
    reader.releaseLock()
  }

  if (chunks.length === 0) return new Uint8Array(0)
  if (chunks.length === 1) return chunks[0]!

  const merged = new Uint8Array(total)
  let offset = 0

  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }

  return merged
}

export async function readBoundedTextBody(request: Request, maxBytes: number): Promise<string> {
  const bytes = await readBoundedBytes(request, maxBytes)
  if (bytes.byteLength === 0) return ''

  return UTF8_DECODER.decode(bytes)
}

export async function parseUrlEncodedBody(req: EnhancedRequest, maxBytes: number): Promise<void> {
  const text = await readBoundedTextBody(req.clone(), maxBytes)
  const params = new URLSearchParams(text)
  const formBody = Object.create(null) as NonNullable<EnhancedRequest['formBody']>
  params.forEach((value, key) => {
    addFormValue(formBody, key, value)
  })
  req.formBody = formBody
}

export async function parseMultipartBody(req: EnhancedRequest, maxBytes: number): Promise<void> {
  const bytes = await readBoundedBytes(req as unknown as Request, maxBytes)
  let formData: FormData

  try {
    const boundedReq = new Request(req.url, {
      method: req.method,
      headers: req.headers,
      body: bytes as unknown as BodyInit,
    })
    formData = await boundedReq.formData()
  }
  catch (parseErr) {
    const message = parseErr instanceof Error ? parseErr.message : 'Invalid multipart body'
    const { HttpError } = await loadHttpError()
    throw new HttpError(400, `Invalid multipart body: ${message}`)
  }

  const formBody: Record<string, unknown> = Object.create(null)
  const files: Record<string, File | File[]> = Object.create(null)
  const MAX_MULTIPART_PARTS = 1000
  let partCount = 0

  formData.forEach((value, key) => {
    partCount++
    if (partCount > MAX_MULTIPART_PARTS)
      return

    if (value instanceof Blob) {
      const blob: Blob = value
      const file = blob instanceof File ? blob : new File([blob], '', { type: blob.type })
      // Browsers submit an empty unnamed File part for untouched optional
      // `<input type="file">` fields; ignore it so `request.hasFile(key)` is
      // false and `request.file(key)` is null (matching Laravel).
      if (file.size === 0 && !file.name)
        return

      if (Object.hasOwn(files, key) && files[key]) {
        if (Array.isArray(files[key])) {
          (files[key] as File[]).push(file)
        }
        else {
          files[key] = [files[key] as File, file]
        }
      }
      else {
        files[key] = file
      }
    }
    else {
      addFormValue(formBody, key, value)
    }
  })

  if (partCount > MAX_MULTIPART_PARTS) {
    const { HttpError } = await loadHttpError()
    throw new HttpError(413, `Multipart form exceeds maximum of ${MAX_MULTIPART_PARTS} parts`)
  }

  Reflect.set(req, 'formBody', formBody)
  Reflect.set(req, 'files', files)
}

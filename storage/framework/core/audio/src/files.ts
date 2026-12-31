export interface AudioByteRange {
  start: number
  end: number
}

/**
 * Parse a single HTTP `Range: bytes=...` header against a file of `size` bytes.
 * Returns `null` when no range was requested (or header is unrecognized),
 * `'unsatisfiable'` when the range cannot be satisfied (status 416).
 */
export function parseAudioByteRange(header: string | null | undefined, size: number): AudioByteRange | null | 'unsatisfiable' {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header ?? '').trim())
  if (!match || (!match[1] && !match[2]))
    return null
  if (!Number.isSafeInteger(size) || size <= 0)
    return 'unsatisfiable'

  if (!match[1]) {
    const length = Math.min(Number(match[2]), size)
    return length > 0 ? { start: size - length, end: size - 1 } : 'unsatisfiable'
  }

  const start = Number(match[1])
  if (start >= size)
    return 'unsatisfiable'

  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  return end >= start ? { start, end } : 'unsatisfiable'
}

const AUDIO_TYPES: Record<string, string> = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg; codecs=opus',
  wav: 'audio/wav',
  flac: 'audio/flac',
  webm: 'audio/webm',
  m3u8: 'application/vnd.apple.mpegurl',
  mpd: 'application/dash+xml',
  vtt: 'text/vtt',
}

/** Infer the Content-Type header for an audio filename or path. */
export function audioContentType(name: string): string {
  return AUDIO_TYPES[name.split(/[?#]/, 1)[0]!.split('.').pop()?.toLowerCase() || ''] || 'application/octet-stream'
}

export function audioAssetHeaders(
  path: string,
  bytes?: number,
  etag?: string,
  protectedMedia = false,
  cacheControl?: string,
): Record<string, string> {
  if ((etag && /[\r\n]/.test(etag)) || (cacheControl && /[\r\n]/.test(cacheControl)))
    throw new TypeError('Invalid audio asset header value')

  const manifest = /\.(?:m3u8|mpd|vtt)$/i.test(path.split(/[?#]/, 1)[0]!)
  const computed = manifest
    ? (protectedMedia ? 'private, no-store' : 'public, max-age=5, s-maxage=30')
    : (protectedMedia ? 'private, max-age=31536000, immutable' : 'public, max-age=31536000, immutable')
  const headers: Record<string, string> = {
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheControl || computed,
    'X-Content-Type-Options': 'nosniff',
  }
  if (bytes !== undefined)
    headers['Content-Length'] = String(bytes)
  if (etag)
    headers.ETag = etag.startsWith('"') ? etag : `"${etag}"`
  return headers
}

export interface AudioFileResponseOptions {
  /** Override filename used to infer Content-Type when passing a Blob. */
  name?: string
  /** Explicit Range header override (defaults to `request.headers.get('range')`). */
  range?: string | null
  etag?: string
  contentType?: string
  protectedMedia?: boolean
  cacheControl?: string
}

/**
 * Stream an audio file (by path or Blob) with full HTTP byte-range support:
 * `206 Partial Content`, `416 Range Not Satisfiable`, `Accept-Ranges: bytes`,
 * `HEAD`, and `If-None-Match` (`304 Not Modified`).
 */
export async function audioFileResponse(
  filePath: string | Blob,
  request?: Request | null,
  options: AudioFileResponseOptions = {},
): Promise<Response> {
  let blob: Blob
  let name: string

  if (typeof filePath === 'string') {
    const file = Bun.file(filePath)
    if (!await file.exists())
      return new Response('Audio file not found', { status: 404 })

    blob = file
    name = options.name ?? filePath
  }
  else {
    blob = filePath
    name = options.name ?? 'audio.bin'
  }

  const size = blob.size
  const type = options.contentType || audioContentType(name)
  const method = request?.method?.toUpperCase() ?? 'GET'
  const rangeHeader = options.range !== undefined ? options.range : request?.headers.get('range')
  const etag = options.etag
    ? (options.etag.startsWith('"') ? options.etag : `"${options.etag}"`)
    : undefined

  if (etag && request) {
    const ifNoneMatch = request.headers.get('if-none-match')
    if (ifNoneMatch && ifNoneMatch.split(',').some(tag => tag.trim() === etag || tag.trim() === '*')) {
      return new Response(null, {
        status: 304,
        headers: {
          ...audioAssetHeaders(name, undefined, etag, options.protectedMedia, options.cacheControl),
          'Content-Type': type,
        },
      })
    }
  }

  // Without a matching strong validator a client must restart the download.
  // This helper has no Last-Modified value to validate a date against.
  const ifRange = request?.headers.get('if-range')
  const range = ifRange == null || ifRange === etag ? parseAudioByteRange(rangeHeader, size) : null
  if (range === 'unsatisfiable') {
    return new Response(null, {
      status: 416,
      headers: {
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes */${size}`,
      },
    })
  }

  if (!range) {
    return new Response(method === 'HEAD' ? null : blob, {
      status: 200,
      headers: {
        ...audioAssetHeaders(name, size, etag, options.protectedMedia, options.cacheControl),
        'Content-Type': type,
      },
    })
  }

  const length = range.end - range.start + 1
  return new Response(method === 'HEAD' ? null : blob.slice(range.start, range.end + 1), {
    status: 206,
    headers: {
      ...audioAssetHeaders(name, length, etag, options.protectedMedia, options.cacheControl),
      'Content-Type': type,
      'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
    },
  })
}

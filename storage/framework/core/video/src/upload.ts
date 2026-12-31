import type { VideoInspection } from './inspect'
import { inspectVideo } from './inspect'

/**
 * The server half of a video upload: what a file that arrived actually is.
 *
 * A device may convert a clip before sending it (`@stacksjs/video/browser`)
 * and say so. Nothing a client says is taken on trust: these read the file.
 */

/**
 * Whether an MP4 or QuickTime file has its index (moov) before its media
 * (mdat), read from the top-level boxes alone. Such a file starts playing
 * before it has arrived; the other kind must be fetched to its end first.
 * The first megabyte of a file is enough to answer. A WebM, or bytes that are
 * not boxes, are false.
 */
export function isFaststart(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 0

  while (offset + 8 <= bytes.byteLength) {
    let size = view.getUint32(offset)
    const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!)
    if (type === 'moov')
      return true
    if (type === 'mdat')
      return false

    let headerSize = 8

    if (size === 1) {
      if (offset + 16 > bytes.byteLength)
        return false

      size = Number(view.getBigUint64(offset + 8))
      headerSize = 16
    }
    // Size 0 runs to the end of the file, and anything smaller than its header is not a box.
    if (!Number.isSafeInteger(size) || size < headerSize)
      return false

    offset += size
  }

  return false
}

export interface WebReadyLimits {
  /** Default 1280. */
  maxLongEdge?: number
  /** Default 720. */
  maxShortEdge?: number
}

/**
 * Why a file is not what `prepareVideoUpload` makes, or an empty list when it
 * is: an MP4 with H.264 video, AAC or no sound, inside the box either way up,
 * with its index first. A client's claim to have converted a clip is worth
 * exactly this check.
 */
export function webReadyProblems(video: Pick<VideoInspection, 'format' | 'videoCodec' | 'audioCodec' | 'hasAudio' | 'width' | 'height'>, faststart: boolean, limits: WebReadyLimits = {}): string[] {
  const long = Math.max(video.width || 0, video.height || 0)
  const short = Math.min(video.width || 0, video.height || 0)
  const maxLong = limits.maxLongEdge !== undefined && Number.isFinite(limits.maxLongEdge) && limits.maxLongEdge > 0 ? limits.maxLongEdge : 1280
  const maxShort = limits.maxShortEdge !== undefined && Number.isFinite(limits.maxShortEdge) && limits.maxShortEdge > 0 ? limits.maxShortEdge : 720
  return [
    video.format !== 'mp4' && `container ${video.format}`,
    video.videoCodec !== 'h264' && `video ${video.videoCodec}`,
    video.hasAudio && video.audioCodec !== 'aac' && `audio ${video.audioCodec}`,
    (!Number.isFinite(video.width) || !Number.isFinite(video.height) || short <= 0 || long > maxLong || short > maxShort) && `size ${video.width}x${video.height}`,
    !faststart && 'not faststart',
  ].filter((problem): problem is string => typeof problem === 'string')
}

export interface InspectedVideoFile extends VideoInspection {
  bytes: number
  faststart: boolean
}

export interface InspectVideoFileOptions {
  /** Initial head bytes to read (default 8 MiB). */
  headBytes?: number
  /** Trailing tail bytes to scan for a trailing `moov` atom (default 4 MiB). */
  tailBytes?: number
}

/** How much of a file is read first: a faststart MP4's whole index, for a clip of a few minutes. */
const HEAD_BYTES = 8 * 1024 * 1024
/** Trailing chunk size read to locate a trailing `moov` atom in large non-faststart MP4/MOV files. */
const TAIL_BYTES = 4 * 1024 * 1024
/** Upper bound on full-file fallback inspection so a multi-GB non-faststart upload cannot OOM the process. */
const MAX_FALLBACK_INSPECT_BYTES = 128 * 1024 * 1024

function boxTypeAt(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset]!,
    bytes[offset + 1]!,
    bytes[offset + 2]!,
    bytes[offset + 3]!,
  )
}

function readBoxHeader(bytes: Uint8Array, offset: number): { type: string, size: number, headerSize: number } | null {
  if (offset < 0 || offset + 8 > bytes.byteLength)
    return null

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let size = view.getUint32(offset)
  const type = boxTypeAt(bytes, offset + 4)
  let headerSize = 8

  if (size === 1) {
    if (offset + 16 > bytes.byteLength)
      return null

    size = Number(view.getBigUint64(offset + 8))
    headerSize = 16
  }

  if (!Number.isSafeInteger(size) || size < headerSize)
    return null

  return { type, size, headerSize }
}

/** Extract the leading `ftyp` box from an MP4/MOV head buffer, if present. */
function extractFtypBox(head: Uint8Array): Uint8Array | null {
  const first = readBoxHeader(head, 0)
  if (!first || first.type !== 'ftyp' || first.size > head.byteLength)
    return null

  return head.subarray(0, first.size)
}

const VALID_MOOV_CHILDREN = new Set(['mvhd', 'trak', 'mvex', 'udta', 'meta', 'iods', 'cmov', 'rmra'])

/** Check whether a candidate `moov` slice begins with a plausible ISO BMFF child atom. */
function looksLikeMoovAtom(bytes: Uint8Array, offset: number, size: number, headerSize: number): boolean {
  if (offset + size > bytes.byteLength)
    return false

  const childOffset = offset + headerSize
  if (childOffset + 8 > offset + size)
    return false

  const child = readBoxHeader(bytes, childOffset)
  if (!child || childOffset + child.size > offset + size)
    return false

  return VALID_MOOV_CHILDREN.has(child.type)
}

/**
 * Scan a trailing file chunk for a complete top-level `moov` atom.
 * Searches backwards for the `moov` fourcc and validates both box bounds and
 * child atom structure so random `mdat` payload bytes are not misidentified.
 */
function findTrailingMoovAtom(tail: Uint8Array): Uint8Array | null {
  for (let i = tail.byteLength - 8; i >= 4; i--) {
    if (
      tail[i] === 0x6D // 'm'
      && tail[i + 1] === 0x6F // 'o'
      && tail[i + 2] === 0x6F // 'o'
      && tail[i + 3] === 0x76 // 'v'
    ) {
      const boxStart = i - 4
      const header = readBoxHeader(tail, boxStart)
      if (!header || header.type !== 'moov')
        continue

      const boxEnd = boxStart + header.size
      if (boxEnd <= tail.byteLength && looksLikeMoovAtom(tail, boxStart, header.size, header.headerSize))
        return tail.subarray(boxStart, boxEnd)
    }
  }

  return null
}

/**
 * Walk top-level ISO BMFF box headers using tiny 16-byte range reads to find the
 * exact byte offset of `moov` even in multi-GB files where `mdat` spans gigabytes.
 */
async function locateMoovByBoxWalk(file: ReturnType<typeof Bun.file>, maxMoovBytes: number): Promise<Uint8Array | null> {
  let offset = 0
  let hops = 0

  while (offset + 8 <= file.size && hops < 64) {
    hops++
    const headerBytes = new Uint8Array(await file.slice(offset, Math.min(offset + 16, file.size)).arrayBuffer())
    const header = readBoxHeader(headerBytes, 0)
    if (!header)
      return null

    if (header.type === 'moov') {
      if (header.size > maxMoovBytes || offset + header.size > file.size)
        return null

      return new Uint8Array(await file.slice(offset, offset + header.size).arrayBuffer())
    }

    if (header.size === 0)
      return null

    offset += header.size
  }

  return null
}

/**
 * Reads what a video file on this machine is without holding it in memory:
 * its first 8 MB, which contain the whole index of a faststart file, then the
 * trailing 4 MB tail chunk (or box-walked `moov`) for large non-faststart
 * MP4/MOV files, and finally a bounded full-file fallback for other containers.
 * Null when it holds no video. Made for a finished upload session, which is a
 * path, not bytes.
 */
export async function inspectVideoFile(path: string, options: InspectVideoFileOptions = {}): Promise<InspectedVideoFile | null> {
  const file = Bun.file(path)
  if (!await file.exists())
    return null

  const headBytes = options.headBytes ?? HEAD_BYTES
  const tailBytes = options.tailBytes ?? TAIL_BYTES
  const head = new Uint8Array(await file.slice(0, headBytes).arrayBuffer())
  const whole = file.size <= headBytes
  let inspection = await inspectVideo(head)

  if (!inspection && !whole) {
    const ftyp = extractFtypBox(head)

    if (ftyp) {
      // Read the trailing tail chunk (last 4 MiB by default) to inspect a trailing `moov` atom.
      const tailStart = Math.max(0, file.size - tailBytes)
      const tail = new Uint8Array(await file.slice(tailStart, file.size).arrayBuffer())
      let moov = findTrailingMoovAtom(tail)
      if (!moov)
        moov = await locateMoovByBoxWalk(file, tailBytes)

      if (moov) {
        const synthetic = new Uint8Array(ftyp.byteLength + moov.byteLength)
        synthetic.set(ftyp, 0)
        synthetic.set(moov, ftyp.byteLength)
        inspection = await inspectVideo(synthetic)
      }
    }

    if (!inspection && file.size <= MAX_FALLBACK_INSPECT_BYTES)
      inspection = await inspectVideo(new Uint8Array(await file.arrayBuffer()))
  }

  if (!inspection)
    return null

  const boxes = inspection.format === 'mp4' || inspection.format === 'mov'
  return { ...inspection, bytes: file.size, faststart: boxes ? isFaststart(head) : false }
}

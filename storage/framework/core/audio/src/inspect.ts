import type { FileHandle } from 'node:fs/promises'
import { open, stat } from 'node:fs/promises'

const MAX_DIRECT_INSPECT_BYTES = 1 * 1024 * 1024 // 1 MiB
const HEAD_INSPECT_BYTES = 256 * 1024 // 256 KiB
const TAIL_OGG_BYTES = 65_536 // Max OGG page size is 65,307 bytes
const MAX_MOOV_BYTES = 4 * 1024 * 1024 // Cap ISO BMFF `moov` box read to 4 MiB

export type InspectedAudioFormat = 'mp3' | 'wav' | 'ogg' | 'opus' | 'flac' | 'm4a' | 'aac'

export interface AudioInspection {
  format: InspectedAudioFormat
  codec: string
  sampleRate: number
  channels: number
  bitDepth?: number
  bitrate?: number
  duration: number
  bytes: number
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  if (offset < 0 || offset + length > bytes.byteLength)
    return ''

  let out = ''
  for (let i = 0; i < length; i++)
    out += String.fromCharCode(bytes[offset + i]!)
  return out
}

function parseWav(bytes: Uint8Array, totalBytes: number): AudioInspection | null {
  if (bytes.byteLength < 44 || ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WAVE')
    return null

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 12
  let audioFormat = 1
  let channels = 0
  let sampleRate = 0
  let byteRate = 0
  let bitDepth = 0
  let dataSize = 0

  while (offset + 8 <= bytes.byteLength) {
    const id = ascii(bytes, offset, 4)
    const size = view.getUint32(offset + 4, true)
    const payload = offset + 8

    if (id === 'fmt ' && payload + 16 <= bytes.byteLength) {
      audioFormat = view.getUint16(payload, true)
      channels = view.getUint16(payload + 2, true)
      sampleRate = view.getUint32(payload + 4, true)
      byteRate = view.getUint32(payload + 8, true)
      bitDepth = view.getUint16(payload + 14, true)
    }
    else if (id === 'data') {
      dataSize = size
      if (sampleRate > 0 && channels > 0)
        break
    }

    offset = payload + size + (size % 2)
  }

  if (sampleRate <= 0 || channels <= 0)
    return null

  const effectiveByteRate = byteRate > 0 ? byteRate : sampleRate * channels * (bitDepth / 8)
  const effectiveDataSize = dataSize > 0 ? dataSize : Math.max(0, totalBytes - 44)
  const duration = effectiveByteRate > 0 ? effectiveDataSize / effectiveByteRate : 0
  const codec = audioFormat === 3
    ? (bitDepth === 64 ? 'pcm_f64le' : 'pcm_f32le')
    : (bitDepth === 24 ? 'pcm_s24le' : bitDepth === 32 ? 'pcm_s32le' : 'pcm_s16le')

  return {
    format: 'wav',
    codec,
    sampleRate,
    channels,
    bitDepth: bitDepth || undefined,
    bitrate: effectiveByteRate > 0 ? effectiveByteRate * 8 : undefined,
    duration: Math.round(duration * 1000) / 1000,
    bytes: totalBytes,
  }
}

function parseFlac(bytes: Uint8Array, totalBytes: number): AudioInspection | null {
  if (bytes.byteLength < 42 || ascii(bytes, 0, 4) !== 'fLaC')
    return null

  let offset = 4

  while (offset + 4 <= bytes.byteLength) {
    const header = bytes[offset]!
    const isLast = (header & 0x80) !== 0
    const blockType = header & 0x7F
    const blockLen = (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!
    const payload = offset + 4

    if (blockType === 0 && payload + 34 <= bytes.byteLength) {
      // STREAMINFO: bytes 10..17 contain sampleRate(20) | channels-1(3) | bps-1(5) | totalSamples(36)
      const b10 = bytes[payload + 10]!
      const b11 = bytes[payload + 11]!
      const b12 = bytes[payload + 12]!
      const b13 = bytes[payload + 13]!
      const sampleRate = (b10 << 12) | (b11 << 4) | (b12 >> 4)
      if (sampleRate <= 0)
        return null

      const channels = ((b12 >> 1) & 0x07) + 1
      const bitDepth = (((b12 & 0x01) << 4) | (b13 >> 4)) + 1
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      const totalSamplesLow = view.getUint32(payload + 14, false)
      const totalSamples = (b13 & 0x0F) * 0x100000000 + totalSamplesLow
      const duration = sampleRate > 0 && totalSamples > 0 ? totalSamples / sampleRate : 0
      const bitrate = duration > 0 ? Math.round((totalBytes * 8) / duration) : undefined
      return {
        format: 'flac',
        codec: 'flac',
        sampleRate,
        channels,
        bitDepth,
        bitrate,
        duration: Math.round(duration * 1000) / 1000,
        bytes: totalBytes,
      }
    }

    offset = payload + blockLen
    if (isLast)
      break
  }

  return null
}

function readOggLastGranule(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  for (let i = bytes.byteLength - 27; i >= 0; i--) {
    if (
      bytes[i] === 0x4F // 'O'
      && bytes[i + 1] === 0x67 // 'g'
      && bytes[i + 2] === 0x67 // 'g'
      && bytes[i + 3] === 0x53 // 'S'
      && bytes[i + 4] === 0 // stream structure version 0
    ) {
      const low = view.getUint32(i + 6, true)
      const high = view.getInt32(i + 10, true)
      if (high < 0)
        continue

      const granule = high * 0x100000000 + low
      if (granule > 0)
        return granule
    }
  }

  return 0
}

function parseOgg(bytes: Uint8Array, totalBytes: number, tailBytes: Uint8Array = bytes): AudioInspection | null {
  if (bytes.byteLength < 47 || ascii(bytes, 0, 4) !== 'OggS')
    return null

  const numSegments = bytes[26]!
  const payloadOffset = 27 + numSegments
  if (payloadOffset + 19 > bytes.byteLength)
    return null

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  if (ascii(bytes, payloadOffset, 8) === 'OpusHead') {
    const channels = bytes[payloadOffset + 9]!
    if (channels <= 0)
      return null

    const preSkip = view.getUint16(payloadOffset + 10, true)
    const inputSampleRate = view.getUint32(payloadOffset + 12, true)
    const sampleRate = inputSampleRate > 0 ? inputSampleRate : 48_000
    const lastGranule = readOggLastGranule(tailBytes) || (tailBytes !== bytes ? readOggLastGranule(bytes) : 0)
    const duration = lastGranule > preSkip ? (lastGranule - preSkip) / 48_000 : 0
    const bitrate = duration > 0 ? Math.round((totalBytes * 8) / duration) : undefined
    return {
      format: 'opus',
      codec: 'opus',
      sampleRate,
      channels,
      bitrate,
      duration: Math.round(duration * 1000) / 1000,
      bytes: totalBytes,
    }
  }

  if (bytes[payloadOffset] === 1 && ascii(bytes, payloadOffset + 1, 6) === 'vorbis' && payloadOffset + 30 <= bytes.byteLength) {
    const channels = bytes[payloadOffset + 11]!
    const sampleRate = view.getUint32(payloadOffset + 12, true)
    if (channels <= 0 || sampleRate <= 0)
      return null

    const nominalBitrate = view.getInt32(payloadOffset + 20, true)
    const lastGranule = readOggLastGranule(tailBytes) || (tailBytes !== bytes ? readOggLastGranule(bytes) : 0)
    const duration = sampleRate > 0 && lastGranule > 0 ? lastGranule / sampleRate : 0
    const bitrate = nominalBitrate > 0
      ? nominalBitrate
      : (duration > 0 ? Math.round((totalBytes * 8) / duration) : undefined)
    return {
      format: 'ogg',
      codec: 'vorbis',
      sampleRate,
      channels,
      bitrate,
      duration: Math.round(duration * 1000) / 1000,
      bytes: totalBytes,
    }
  }

  return null
}

function findIsoBox(bytes: Uint8Array, start: number, end: number, targetType: string): { start: number, end: number, headerSize: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = start

  while (offset + 8 <= end) {
    let size = view.getUint32(offset, false)
    const type = ascii(bytes, offset + 4, 4)
    let headerSize = 8

    if (size === 1) {
      if (offset + 16 > end)
        return null

      size = Number(view.getBigUint64(offset + 8, false))
      headerSize = 16
    }
    else if (size === 0) {
      size = end - offset
    }

    if (size < headerSize || offset + size > end)
      return null
    if (type === targetType)
      return { start: offset, end: offset + size, headerSize }

    offset += size
  }

  return null
}

function parseM4a(bytes: Uint8Array, totalBytes: number): AudioInspection | null {
  if (bytes.byteLength < 12 || ascii(bytes, 4, 4) !== 'ftyp')
    return null

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const moov = findIsoBox(bytes, 0, bytes.byteLength, 'moov')
  if (!moov)
    return null

  let duration = 0
  const mvhd = findIsoBox(bytes, moov.start + moov.headerSize, moov.end, 'mvhd')

  if (mvhd) {
    const p = mvhd.start + mvhd.headerSize
    const version = bytes[p]!

    if (version === 1 && p + 32 <= mvhd.end) {
      const timescale = view.getUint32(p + 20, false)
      const rawDur = view.getBigUint64(p + 24, false)
      if (timescale > 0 && rawDur !== 0xFFFFFFFFFFFFFFFFn)
        duration = Number(rawDur) / timescale
    }
    else if (p + 20 <= mvhd.end) {
      const timescale = view.getUint32(p + 12, false)
      const dur = view.getUint32(p + 16, false)
      if (timescale > 0 && dur !== 0xFFFFFFFF)
        duration = dur / timescale
    }
  }

  let sampleRate = 0
  let channels = 0
  let bitDepth: number | undefined
  let codec = 'aac'
  let bitrate: number | undefined

  // Walk all `trak` boxes inside `moov` to find the audio track (`hdlr` == 'soun' or `stsd` audio entry)
  let offset = moov.start + moov.headerSize

  while (offset + 8 <= moov.end) {
    const trak = findIsoBox(bytes, offset, moov.end, 'trak')
    if (!trak)
      break

    offset = trak.end

    const mdia = findIsoBox(bytes, trak.start + trak.headerSize, trak.end, 'mdia')
    if (!mdia)
      continue

    const hdlr = findIsoBox(bytes, mdia.start + mdia.headerSize, mdia.end, 'hdlr')

    if (hdlr && hdlr.start + hdlr.headerSize + 12 <= hdlr.end) {
      const handlerType = ascii(bytes, hdlr.start + hdlr.headerSize + 8, 4)
      if (handlerType !== 'soun')
        continue
    }

    if (duration <= 0) {
      const mdhd = findIsoBox(bytes, mdia.start + mdia.headerSize, mdia.end, 'mdhd')

      if (mdhd) {
        const p = mdhd.start + mdhd.headerSize
        const version = bytes[p]!

        if (version === 1 && p + 32 <= mdhd.end) {
          const ts = view.getUint32(p + 20, false)
          const rawD = view.getBigUint64(p + 24, false)
          if (ts > 0 && rawD !== 0xFFFFFFFFFFFFFFFFn)
            duration = Number(rawD) / ts
        }
        else if (p + 20 <= mdhd.end) {
          const ts = view.getUint32(p + 12, false)
          const d = view.getUint32(p + 16, false)
          if (ts > 0 && d !== 0xFFFFFFFF)
            duration = d / ts
        }
      }
    }

    const minf = findIsoBox(bytes, mdia.start + mdia.headerSize, mdia.end, 'minf')
    const stbl = minf ? findIsoBox(bytes, minf.start + minf.headerSize, minf.end, 'stbl') : null
    const stsd = stbl ? findIsoBox(bytes, stbl.start + stbl.headerSize, stbl.end, 'stsd') : null

    if (stsd) {
      // stsd payload: version(1) + flags(3) + entryCount(4) + first SampleEntry
      const entryOffset = stsd.start + stsd.headerSize + 8

      if (entryOffset + 36 <= stsd.end) {
        const entryType = ascii(bytes, entryOffset + 4, 4)
        codec = entryType === 'mp4a'
          ? 'aac'
          : entryType === 'alac'
            ? 'alac'
            : entryType === 'Opus'
              ? 'opus'
              : entryType === 'fLaC'
                ? 'flac'
                : entryType.trim().toLowerCase() || 'aac'
        // AudioSampleEntry: 8-byte header + 6 reserved + 2 dataRefIdx + 8 reserved + 2 channels + 2 sampleSize + 4 preDefined/reserved + 4 sampleRate(16.16)
        channels = view.getUint16(entryOffset + 24, false)
        const rawSampleSize = view.getUint16(entryOffset + 26, false)
        if (rawSampleSize > 0 && (codec === 'alac' || codec === 'flac' || codec.startsWith('pcm')))
          bitDepth = rawSampleSize
        sampleRate = view.getUint16(entryOffset + 32, false)
        break
      }
    }
  }

  if (sampleRate <= 0 || channels <= 0)
    return null

  if (duration > 0)
    bitrate = Math.round((totalBytes * 8) / duration)

  return {
    format: 'm4a',
    codec,
    sampleRate,
    channels,
    ...(bitDepth ? { bitDepth } : {}),
    ...(bitrate ? { bitrate } : {}),
    duration: Math.round(duration * 1000) / 1000,
    bytes: totalBytes,
  }
}

const ADTS_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350]

function parseAdtsAac(bytes: Uint8Array, totalBytes: number): AudioInspection | null {
  if (bytes.byteLength < 7)
    return null
  if (bytes[0] !== 0xFF || (bytes[1]! & 0xF6) !== 0xF0)
    return null

  const srIndex = (bytes[2]! >> 2) & 0x0F
  const sampleRate = ADTS_SAMPLE_RATES[srIndex]
  if (!sampleRate)
    return null

  const channels = ((bytes[2]! & 0x01) << 2) | ((bytes[3]! >> 6) & 0x03)
  if (channels <= 0)
    return null

  let offset = 0
  let frames = 0

  while (offset + 7 <= bytes.byteLength && bytes[offset] === 0xFF && (bytes[offset + 1]! & 0xF6) === 0xF0) {
    const frameLength = ((bytes[offset + 3]! & 0x03) << 11) | (bytes[offset + 4]! << 3) | ((bytes[offset + 5]! >> 5) & 0x07)
    if (frameLength < 7 || offset + frameLength > bytes.byteLength)
      break

    offset += frameLength
    frames++
  }

  const effectiveFrames = frames > 0 && offset > 0 && bytes.byteLength < totalBytes
    ? frames * (totalBytes / offset)
    : frames
  const duration = effectiveFrames > 0 ? (effectiveFrames * 1024) / sampleRate : 0
  const bitrate = duration > 0 ? Math.round((totalBytes * 8) / duration) : undefined
  return {
    format: 'aac',
    codec: 'aac',
    sampleRate,
    channels,
    ...(bitrate ? { bitrate } : {}),
    duration: Math.round(duration * 1000) / 1000,
    bytes: totalBytes,
  }
}

const MPEG1_L3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
const MPEG2_L3_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
const MPEG_SAMPLE_RATES: Record<number, readonly number[]> = {
  3: [44100, 48000, 32000], // MPEG 1
  2: [22050, 24000, 16000], // MPEG 2
  0: [11025, 12000, 8000], // MPEG 2.5
}

function parseMp3(bytes: Uint8Array, totalBytes: number, baseFileOffset = 0, hasId3v1Override?: boolean): AudioInspection | null {
  let offset = 0
  // Skip ID3v2 header if present at start of file
  if (baseFileOffset === 0 && bytes.byteLength >= 10 && ascii(bytes, 0, 3) === 'ID3') {
    const tagSize = ((bytes[6]! & 0x7F) << 21)
      | ((bytes[7]! & 0x7F) << 14)
      | ((bytes[8]! & 0x7F) << 7)
      | (bytes[9]! & 0x7F)
    const hasFooter = (bytes[5]! & 0x10) !== 0
    offset = 10 + tagSize + (hasFooter ? 10 : 0)
  }

  const scanLimit = Math.min(bytes.byteLength - 4, offset + 65_536)

  for (let i = offset; i <= scanLimit; i++) {
    if (bytes[i] !== 0xFF || (bytes[i + 1]! & 0xE0) !== 0xE0)
      continue

    const versionBits = (bytes[i + 1]! >> 3) & 0x03
    const layerBits = (bytes[i + 1]! >> 1) & 0x03
    if (versionBits === 1 || layerBits === 0)
      continue

    const bitrateIndex = (bytes[i + 2]! >> 4) & 0x0F
    const srIndex = (bytes[i + 2]! >> 2) & 0x03
    if (bitrateIndex === 0 || bitrateIndex === 15 || srIndex === 3)
      continue

    const srTable = MPEG_SAMPLE_RATES[versionBits]
    if (!srTable)
      continue

    const sampleRate = srTable[srIndex]!
    const isMpeg1 = versionBits === 3
    const bitrateKbps = isMpeg1 ? MPEG1_L3_BITRATES[bitrateIndex]! : MPEG2_L3_BITRATES[bitrateIndex]!
    if (!bitrateKbps)
      continue

    const channelMode = (bytes[i + 3]! >> 6) & 0x03
    const channels = channelMode === 3 ? 1 : 2
    const samplesPerFrame = layerBits === 3 ? 384 : (isMpeg1 || layerBits === 2 ? 1152 : 576)

    const hasId3v1 = hasId3v1Override !== undefined
      ? hasId3v1Override
      : (bytes.byteLength >= 128 && ascii(bytes, bytes.byteLength - 128, 3) === 'TAG')
    const audioBytes = Math.max(0, totalBytes - (baseFileOffset + i) - (hasId3v1 ? 128 : 0))

    // Check for Xing / Info VBR header inside the first frame
    const sideInfoSize = isMpeg1 ? (channels === 1 ? 17 : 32) : (channels === 1 ? 9 : 17)
    const xingOffset = i + 4 + sideInfoSize
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let vbrFrames = 0

    if (xingOffset + 12 <= bytes.byteLength) {
      const tag = ascii(bytes, xingOffset, 4)

      if (tag === 'Xing' || tag === 'Info') {
        const flags = view.getUint32(xingOffset + 4, false)
        if ((flags & 0x01) !== 0)
          vbrFrames = view.getUint32(xingOffset + 8, false)
      }
    }
    // Check for VBRI header at offset +36 from frame start
    if (!vbrFrames && i + 36 + 18 <= bytes.byteLength && ascii(bytes, i + 36, 4) === 'VBRI')
      vbrFrames = view.getUint32(i + 36 + 14, false)

    let duration: number
    let bitrate: number

    if (vbrFrames > 0) {
      duration = (vbrFrames * samplesPerFrame) / sampleRate
      bitrate = duration > 0 ? Math.round((audioBytes * 8) / duration) : bitrateKbps * 1000
    }
    else {
      bitrate = bitrateKbps * 1000
      duration = bitrate > 0 ? (audioBytes * 8) / bitrate : 0
    }

    return {
      format: 'mp3',
      codec: 'mp3',
      sampleRate,
      channels,
      bitrate,
      duration: Math.round(duration * 1000) / 1000,
      bytes: totalBytes,
    }
  }

  return null
}

async function readSlice(handle: FileHandle, offset: number, length: number): Promise<Uint8Array> {
  if (length <= 0)
    return new Uint8Array(0)

  const buf = new Uint8Array(length)
  let totalRead = 0

  while (totalRead < length) {
    const { bytesRead } = await handle.read(buf, totalRead, length - totalRead, offset + totalRead)
    if (bytesRead <= 0)
      break

    totalRead += bytesRead
  }

  return totalRead === length ? buf : buf.subarray(0, totalRead)
}

/**
 * Walk top-level ISO BMFF boxes on disk via bounded header reads so large
 * `mdat` payloads are skipped in O(1) without loading the file into RAM.
 */
async function readM4aFtypAndMoov(handle: FileHandle, totalBytes: number): Promise<Uint8Array | null> {
  const headerBuf = new Uint8Array(16)
  let offset = 0
  let ftypSlice: Uint8Array | null = null
  let moovSlice: Uint8Array | null = null
  let boxesVisited = 0

  while (offset + 8 <= totalBytes && boxesVisited < 64) {
    boxesVisited++
    const hdr = await readSlice(handle, offset, Math.min(16, totalBytes - offset))
    if (hdr.byteLength < 8)
      break

    headerBuf.set(hdr)
    const view = new DataView(headerBuf.buffer, headerBuf.byteOffset, hdr.byteLength)
    let size = view.getUint32(0, false)
    const type = ascii(headerBuf, 4, 4)
    let headerSize = 8

    if (size === 1) {
      if (hdr.byteLength < 16)
        break

      size = Number(view.getBigUint64(8, false))
      headerSize = 16
    }
    else if (size === 0) {
      size = totalBytes - offset
    }

    if (!Number.isFinite(size) || size < headerSize || offset + size > totalBytes)
      break

    if (type === 'ftyp' && !ftypSlice && size <= 65_536) {
      ftypSlice = await readSlice(handle, offset, size)
    }
    else if (type === 'moov') {
      if (size > MAX_MOOV_BYTES)
        return null

      moovSlice = await readSlice(handle, offset, size)
      if (ftypSlice)
        break
    }

    offset += size
  }

  if (!ftypSlice || !moovSlice)
    return null

  const combined = new Uint8Array(ftypSlice.byteLength + moovSlice.byteLength)
  combined.set(ftypSlice, 0)
  combined.set(moovSlice, ftypSlice.byteLength)
  return combined
}

/**
 * Inspect an audio file path or raw bytes without external binaries.
 * Supports MP3 (ID3/MPEG frames + Xing/VBRI VBR headers), WAV (RIFF/fmt/data),
 * OGG/Opus & OGG/Vorbis, FLAC, and M4A/AAC containers.
 *
 * File paths are inspected via bounded header/tail reads rather than loading
 * the entire file into RAM, preventing OOM on large WAV/FLAC/M4A recordings.
 */
export async function inspectAudio(filePathOrBytes: string | Uint8Array | ArrayBuffer): Promise<AudioInspection | null> {
  if (typeof filePathOrBytes === 'string') {
    let handle: FileHandle | undefined

    try {
      const info = await stat(filePathOrBytes)
      const totalBytes = info.size
      if (totalBytes < 4)
        return null

      handle = await open(filePathOrBytes, 'r')

      // Small files (<= 1 MiB) can be read directly in one bounded call
      if (totalBytes <= MAX_DIRECT_INSPECT_BYTES) {
        const bytes = await readSlice(handle, 0, totalBytes)
        return (
          parseWav(bytes, totalBytes)
          ?? parseFlac(bytes, totalBytes)
          ?? parseOgg(bytes, totalBytes)
          ?? parseM4a(bytes, totalBytes)
          ?? parseAdtsAac(bytes, totalBytes)
          ?? parseMp3(bytes, totalBytes)
        )
      }

      // Large files: read bounded header slice only (256 KiB)
      const head = await readSlice(handle, 0, Math.min(HEAD_INSPECT_BYTES, totalBytes))
      if (head.byteLength < 4)
        return null

      const magic = ascii(head, 0, 4)
      if (magic === 'RIFF')
        return parseWav(head, totalBytes)

      if (magic === 'fLaC')
        return parseFlac(head, totalBytes)

      if (magic === 'OggS') {
        const tailLen = Math.min(TAIL_OGG_BYTES, totalBytes)
        const tail = await readSlice(handle, totalBytes - tailLen, tailLen)
        return parseOgg(head, totalBytes, tail)
      }

      if (head.byteLength >= 12 && ascii(head, 4, 4) === 'ftyp') {
        const inlineM4a = parseM4a(head, totalBytes)
        if (inlineM4a)
          return inlineM4a

        const boxes = await readM4aFtypAndMoov(handle, totalBytes)
        return boxes ? parseM4a(boxes, totalBytes) : null
      }

      const adts = parseAdtsAac(head, totalBytes)
      if (adts)
        return adts

      // MP3: check ID3v1 tag at tail and seek past large ID3v2 headers if needed
      const tail128 = totalBytes >= 128 ? await readSlice(handle, totalBytes - 128, 128) : new Uint8Array(0)
      const hasId3v1 = tail128.byteLength >= 3 && ascii(tail128, 0, 3) === 'TAG'

      if (head.byteLength >= 10 && ascii(head, 0, 3) === 'ID3') {
        const tagSize = ((head[6]! & 0x7F) << 21)
          | ((head[7]! & 0x7F) << 14)
          | ((head[8]! & 0x7F) << 7)
          | (head[9]! & 0x7F)
        const hasFooter = (head[5]! & 0x10) !== 0
        const id3End = 10 + tagSize + (hasFooter ? 10 : 0)

        if (id3End >= head.byteLength - 4 && id3End < totalBytes) {
          const frameSlice = await readSlice(handle, id3End, Math.min(65_536, totalBytes - id3End))
          return parseMp3(frameSlice, totalBytes, id3End, hasId3v1)
        }
      }

      return parseMp3(head, totalBytes, 0, hasId3v1)
    }
    catch {
      return null
    }
    finally {
      await handle?.close().catch(() => {})
    }
  }

  const bytes = filePathOrBytes instanceof Uint8Array ? filePathOrBytes : new Uint8Array(filePathOrBytes)
  const totalBytes = bytes.byteLength
  if (bytes.byteLength < 4)
    return null

  return (
    parseWav(bytes, totalBytes)
    ?? parseFlac(bytes, totalBytes)
    ?? parseOgg(bytes, totalBytes)
    ?? parseM4a(bytes, totalBytes)
    ?? parseAdtsAac(bytes, totalBytes)
    ?? parseMp3(bytes, totalBytes)
  )
}

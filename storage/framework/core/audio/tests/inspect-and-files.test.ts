import { describe, expect, test } from 'bun:test'
import { audioContentType, audioFileResponse, inspectAudio, parseAudioByteRange } from '../src'

const fixture = (name: string): string => new URL(`fixtures/${name}`, import.meta.url).pathname

function makeWav(sampleRate: number, channels: number, bitDepth: number, durationSeconds: number): Uint8Array {
  const numSamples = Math.round(sampleRate * durationSeconds)
  const blockAlign = channels * (bitDepth / 8)
  const dataSize = numSamples * blockAlign
  const buf = new Uint8Array(44 + dataSize)
  const view = new DataView(buf.buffer)
  buf.set([0x52, 0x49, 0x46, 0x46], 0) // RIFF
  view.setUint32(4, 36 + dataSize, true)
  buf.set([0x57, 0x41, 0x56, 0x45], 8) // WAVE
  buf.set([0x66, 0x6D, 0x74, 0x20], 12) // fmt
  view.setUint32(16, 16, true) // fmt size
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * blockAlign, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, bitDepth, true)
  buf.set([0x64, 0x61, 0x74, 0x61], 36) // data
  view.setUint32(40, dataSize, true)
  return buf
}

function makeFlac(sampleRate: number, channels: number, bitDepth: number, totalSamples: number): Uint8Array {
  const buf = new Uint8Array(42)
  buf.set([0x66, 0x4C, 0x61, 0x43], 0) // fLaC
  buf[4] = 0x80 // last metadata block, type 0 (STREAMINFO)
  buf[5] = 0
  buf[6] = 0
  buf[7] = 34
  // STREAMINFO starts at offset 8; bytes 10..17 hold sampleRate(20) | channels-1(3) | bps-1(5) | totalSamples(36)
  const base = 8 + 10
  const ch = (channels - 1) & 0x07
  const bps = (bitDepth - 1) & 0x1F
  buf[base] = (sampleRate >> 12) & 0xFF
  buf[base + 1] = (sampleRate >> 4) & 0xFF
  buf[base + 2] = ((sampleRate & 0x0F) << 4) | (ch << 1) | ((bps >> 4) & 0x01)
  buf[base + 3] = ((bps & 0x0F) << 4) | (Math.floor(totalSamples / 0x100000000) & 0x0F)
  new DataView(buf.buffer).setUint32(base + 4, totalSamples >>> 0, false)
  return buf
}

describe('inspectAudio', () => {
  test('probes WAV headers for sampleRate, channels, bitDepth, bitrate, and duration', async () => {
    const wav = makeWav(44100, 2, 16, 2.5)
    const info = await inspectAudio(wav)
    expect(info).toMatchObject({
      format: 'wav',
      codec: 'pcm_s16le',
      sampleRate: 44100,
      channels: 2,
      bitDepth: 16,
      bitrate: 1_411_200,
      duration: 2.5,
      bytes: wav.byteLength,
    })
  })

  test('probes FLAC STREAMINFO headers', async () => {
    const flac = makeFlac(48000, 2, 24, 48000 * 3)
    const info = await inspectAudio(flac)
    expect(info).toMatchObject({
      format: 'flac',
      codec: 'flac',
      sampleRate: 48000,
      channels: 2,
      bitDepth: 24,
      duration: 3,
    })
  })

  test('probes real MP3 fixtures (mono CBR and VBR)', async () => {
    const mono = await inspectAudio(fixture('voice-mp3-mono.mp3'))
    expect(mono).not.toBeNull()
    expect(mono!.format).toBe('mp3')
    expect(mono!.channels).toBe(1)
    expect(mono!.sampleRate).toBeGreaterThan(0)
    expect(mono!.duration).toBeGreaterThan(0)

    const vbr = await inspectAudio(fixture('voice-mp3-vbr.mp3'))
    expect(vbr).not.toBeNull()
    expect(vbr!.format).toBe('mp3')
    expect(vbr!.sampleRate).toBeGreaterThan(0)
    expect(vbr!.duration).toBeGreaterThan(0)
  })

  test('probes real OGG/Opus and M4A/AAC fixtures', async () => {
    const opus = await inspectAudio(fixture('voice-opus-silk.opus'))
    expect(opus).not.toBeNull()
    expect(opus!.format).toBe('opus')
    expect(opus!.codec).toBe('opus')
    expect(opus!.channels).toBeGreaterThan(0)
    expect(opus!.duration).toBeGreaterThan(0)

    const m4a = await inspectAudio(fixture('voice-aac-lc.m4a'))
    expect(m4a).not.toBeNull()
    expect(m4a!.format).toBe('m4a')
    expect(m4a!.codec).toBe('aac')
    expect(m4a!.sampleRate).toBeGreaterThan(0)
    expect(m4a!.channels).toBeGreaterThan(0)
    expect(m4a!.duration).toBeGreaterThan(0)
  })

  test('returns null for missing files or non-audio bytes', async () => {
    expect(await inspectAudio('/nonexistent/file.mp3')).toBeNull()
    expect(await inspectAudio(new Uint8Array([1, 2, 3, 4, 5, 6]))).toBeNull()
  })
})

describe('audioFileResponse', () => {
  test('parses Range headers and infers audio content types', () => {
    expect(parseAudioByteRange('bytes=0-10', 100)).toEqual({ start: 0, end: 10 })
    expect(parseAudioByteRange('bytes=-25', 100)).toEqual({ start: 75, end: 99 })
    expect(parseAudioByteRange('bytes=200-300', 100)).toBe('unsatisfiable')
    expect(audioContentType('track.mp3')).toBe('audio/mpeg')
    expect(audioContentType('voice.opus')).toBe('audio/ogg; codecs=opus')
    expect(audioContentType('podcast.m4a')).toBe('audio/mp4')
  })

  test('streams 200 full body, 206 byte range, 416 unsatisfiable, 304 ETag, HEAD, and 404 missing', async () => {
    const path = fixture('voice-mp3-mono.mp3')
    const totalSize = Bun.file(path).size

    // 200 full
    const full = await audioFileResponse(path, new Request('https://app.test/audio/voice.mp3'), { etag: 'v1' })
    expect(full.status).toBe(200)
    expect(full.headers.get('accept-ranges')).toBe('bytes')
    expect(full.headers.get('content-type')).toBe('audio/mpeg')
    expect(full.headers.get('content-length')).toBe(String(totalSize))
    expect(full.headers.get('etag')).toBe('"v1"')
    expect((await full.arrayBuffer()).byteLength).toBe(totalSize)

    // 206 partial
    const partial = await audioFileResponse(path, new Request('https://app.test/audio/voice.mp3', {
      headers: { Range: 'bytes=0-99' },
    }))
    expect(partial.status).toBe(206)
    expect(partial.headers.get('content-range')).toBe(`bytes 0-99/${totalSize}`)
    expect(partial.headers.get('content-length')).toBe('100')
    expect((await partial.arrayBuffer()).byteLength).toBe(100)

    // 416 unsatisfiable
    const oob = await audioFileResponse(path, new Request('https://app.test/audio/voice.mp3', {
      headers: { Range: `bytes=${totalSize + 10}-${totalSize + 50}` },
    }))
    expect(oob.status).toBe(416)
    expect(oob.headers.get('content-range')).toBe(`bytes */${totalSize}`)

    // 304 Not Modified
    const cached = await audioFileResponse(path, new Request('https://app.test/audio/voice.mp3', {
      headers: { 'If-None-Match': '"v1"' },
    }), { etag: 'v1' })
    expect(cached.status).toBe(304)

    // HEAD
    const head = await audioFileResponse(path, new Request('https://app.test/audio/voice.mp3', { method: 'HEAD' }))
    expect(head.status).toBe(200)
    expect((await head.arrayBuffer()).byteLength).toBe(0)

    // 404
    const missing = await audioFileResponse('/nonexistent/voice.mp3', new Request('https://app.test/audio/missing.mp3'))
    expect(missing.status).toBe(404)
  })
})

test('resumes audio only when If-Range matches this file version', async () => {
  const resume = (validator: string, etag?: string) => audioFileResponse(new Blob(['new audio']), new Request('https://app.test/track.mp3', {
    headers: { Range: 'bytes=4-', 'If-Range': validator },
  }), { etag })

  const stale = await resume('"old"', 'new')
  expect(stale.status).toBe(200)
  expect(await stale.text()).toBe('new audio')
  expect((await resume('W/"new"', 'new')).status).toBe(200)
  expect((await resume('"new"')).status).toBe(200)
  const partial = await resume('"new"', 'new')
  expect(partial.status).toBe(206)
  expect(await partial.text()).toBe('audio')
})

test('keeps manifest caching when the URL has a query or fragment', async () => {
  const playlist = await audioFileResponse(new Blob([]), null, { name: 'stream.m3u8?version=1', protectedMedia: true })
  expect(playlist.headers.get('Cache-Control')).toBe('private, no-store')
  const captions = await audioFileResponse(new Blob([]), null, { name: 'captions.vtt#chapter' })
  expect(captions.headers.get('Cache-Control')).toBe('public, max-age=5, s-maxage=30')
})

import { describe, expect, it } from 'bun:test'
import {
  audioAssetHeaders,
  audioResponseHeaders,
  createWaveform,
  inspectAudio,
  negotiateAudioOutput,
  parseAudioByteRange,
  prepareSpeechAudio,
  recommendAudioBitrate,
  signAudioAsset,
  verifyAudioAsset,
} from '../src/index'

function makeIsoBox(type: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + payload.byteLength)
  const view = new DataView(out.buffer)
  view.setUint32(0, out.byteLength, false)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(payload, 8)
  return out
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

describe('audio hardening edge cases', () => {
  it('rejects corrupt FLAC, OGG/Opus, OGG/Vorbis, M4A, and truncated binary headers in inspectAudio', async () => {
    expect(await inspectAudio(new Uint8Array(0))).toBeNull()
    expect(await inspectAudio(new Uint8Array([0x52, 0x49, 0x46]))).toBeNull()

    // FLAC STREAMINFO with sampleRate = 0 must return null
    const badFlac = new Uint8Array(42)
    badFlac.set([0x66, 0x4C, 0x61, 0x43, 0x80, 0x00, 0x00, 0x22], 0)
    // bytes 18..20 (payload + 10..12) left 0 => sampleRate = 0
    expect(await inspectAudio(badFlac)).toBeNull()

    // OGG/Opus with 0 channels must return null
    const badOpus = new Uint8Array(64)
    badOpus.set([0x4F, 0x67, 0x67, 0x53], 0) // 'OggS'
    badOpus[26] = 1 // 1 segment => payloadOffset = 28
    const opusHead = 'OpusHead'
    for (let i = 0; i < opusHead.length; i++) badOpus[28 + i] = opusHead.charCodeAt(i)
    badOpus[28 + 9] = 0 // 0 channels
    expect(await inspectAudio(badOpus)).toBeNull()

    // OGG/Vorbis with 0 sampleRate or 0 channels must return null
    const badVorbis = new Uint8Array(64)
    badVorbis.set([0x4F, 0x67, 0x67, 0x53], 0)
    badVorbis[26] = 1
    badVorbis[28] = 1
    const vorbisTag = 'vorbis'
    for (let i = 0; i < vorbisTag.length; i++) badVorbis[29 + i] = vorbisTag.charCodeAt(i)
    badVorbis[28 + 11] = 2 // 2 channels
    // sampleRate at payloadOffset + 12 stays 0
    expect(await inspectAudio(badVorbis)).toBeNull()

    // M4A with sampleRate = 0 and channels = 2 must return null
    const buildM4a = (mvhdDur: number, channels: number, sampleRate: number): Uint8Array => {
      const ftyp = makeIsoBox('ftyp', new Uint8Array([0x4D, 0x34, 0x41, 0x20, 0, 0, 0, 0]))
      const mvhdPayload = new Uint8Array(24)
      const mvhdView = new DataView(mvhdPayload.buffer)
      mvhdView.setUint32(12, 1000, false) // timescale
      mvhdView.setUint32(16, mvhdDur, false) // duration
      const mvhd = makeIsoBox('mvhd', mvhdPayload)

      const hdlrPayload = new Uint8Array(16)
      for (let i = 0; i < 4; i++) hdlrPayload[8 + i] = 'soun'.charCodeAt(i)
      const hdlr = makeIsoBox('hdlr', hdlrPayload)

      const sampleEntry = new Uint8Array(36)
      const seView = new DataView(sampleEntry.buffer)
      seView.setUint32(0, 36, false)
      for (let i = 0; i < 4; i++) sampleEntry[4 + i] = 'mp4a'.charCodeAt(i)
      seView.setUint16(24, channels, false)
      seView.setUint16(32, sampleRate, false)
      const stsdPayload = concatBytes(new Uint8Array(8), sampleEntry)
      const stsd = makeIsoBox('stsd', stsdPayload)
      const stbl = makeIsoBox('stbl', stsd)
      const minf = makeIsoBox('minf', stbl)
      const mdia = makeIsoBox('mdia', concatBytes(hdlr, minf))
      const trak = makeIsoBox('trak', mdia)
      const moov = makeIsoBox('moov', concatBytes(mvhd, trak))
      return concatBytes(ftyp, moov)
    }

    expect(await inspectAudio(buildM4a(5000, 2, 0))).toBeNull()
    expect(await inspectAudio(buildM4a(5000, 0, 44100))).toBeNull()

    // M4A with ISO unknown duration sentinel (0xFFFFFFFF) reports 0 instead of 4294967s
    const unknownDurM4a = await inspectAudio(buildM4a(0xFFFFFFFF, 2, 48000))
    expect(unknownDurM4a).not.toBeNull()
    expect(unknownDurM4a?.sampleRate).toBe(48000)
    expect(unknownDurM4a?.channels).toBe(2)
    expect(unknownDurM4a?.duration).toBe(0)

    // MP3 with huge ID3v2 tagSize beyond buffer returns null cleanly
    const hugeId3 = new Uint8Array(16)
    hugeId3.set([0x49, 0x44, 0x33, 0x04, 0x00, 0x10, 0x7F, 0x7F, 0x7F, 0x7F], 0)
    expect(await inspectAudio(hugeId3)).toBeNull()
  })

  it('guards createWaveform, recommendAudioBitrate, and negotiateAudioOutput against NaN/Infinity', () => {
    expect(() => createWaveform([new Float32Array([0.1, 0.2])], Number.NaN)).toThrow(/positive sample rate/)
    expect(() => createWaveform([new Float32Array([0.1, 0.2])], Number.POSITIVE_INFINITY)).toThrow(/positive sample rate/)

    // NaN samples and Infinity precision fall back safely without corrupting peaks or throwing RangeError
    const wf = createWaveform([new Float32Array([0.25, -0.5, 0.75, -0.25])], 44100, Number.NaN, Number.POSITIVE_INFINITY)
    expect(wf.samplesPerPeak).toBe(1)
    expect(wf.peaks[0]?.length).toBe(8)
    expect(wf.peaks[0]?.every(v => Number.isFinite(v) && v >= -1 && v <= 1)).toBe(true)

    // Empty channel produces zero duration and empty peaks
    const emptyWf = createWaveform([new Float32Array(0)], 48000)
    expect(emptyWf.duration).toBe(0)
    expect(emptyWf.peaks[0]).toEqual([])

    // NaN or non-positive source bitrate/channels/sampleRate does not produce NaN bitrate
    const rec = recommendAudioBitrate(
      'opus',
      { codec: 'mp3', container: 'mp3', duration: 10, sampleRate: Number.NaN, channels: Number.NaN, bitrate: Number.NaN },
      'general',
    )
    expect(Number.isFinite(rec)).toBe(true)
    expect(rec).toBeGreaterThanOrEqual(32000)

    // Non-finite q weights are ignored rather than winning via Infinity
    const outputs = [
      { format: 'opus' as const, container: 'ogg' as const, mimeType: 'audio/ogg; codecs=opus' as const, extension: 'ogg' as const, bitrate: 96000, action: 'transcode' as const, available: true },
      { format: 'mp3' as const, container: 'mp3' as const, mimeType: 'audio/mpeg' as const, extension: 'mp3' as const, bitrate: 128000, action: 'copy' as const, available: true },
    ]
    expect(negotiateAudioOutput(outputs, 'audio/mpeg;q=Infinity, audio/ogg;q=0.5')?.format).toBe('opus')
    expect(negotiateAudioOutput(outputs, 'audio/mpeg;q=-1, audio/ogg;q=0.2')?.format).toBe('opus')
  })

  it('hardens byte range parsing, asset/response headers, and asset signature verification', () => {
    expect(parseAudioByteRange('bytes=0-10', Number.NaN)).toBe('unsatisfiable')
    expect(parseAudioByteRange('bytes=0-10', Number.POSITIVE_INFINITY)).toBe('unsatisfiable')
    expect(parseAudioByteRange('bytes=0-', Number.POSITIVE_INFINITY)).toBe('unsatisfiable')
    expect(parseAudioByteRange('bytes=0-10', 10.5)).toBe('unsatisfiable')
    expect(parseAudioByteRange('bytes=0-10', -5)).toBe('unsatisfiable')

    expect(() => audioAssetHeaders('track.mp3', 100, 'bad\r\nX-Evil: 1')).toThrow(/Invalid audio asset header/)
    expect(() => audioAssetHeaders('track.mp3', 100, 'ok', false, 'public\r\nSet-Cookie: a=b')).toThrow(/Invalid audio asset header/)

    expect(() => audioResponseHeaders(-1, 'ok', 'audio/mpeg')).toThrow(/Invalid audio response header/)
    expect(() => audioResponseHeaders(Number.NaN, 'ok', 'audio/mpeg')).toThrow(/Invalid audio response header/)
    expect(() => audioResponseHeaders(12.5, 'ok', 'audio/mpeg')).toThrow(/Invalid audio response header/)

    const now = 1_700_000_000_000
    const pastExp = Math.floor(now / 1000) - 60
    const sig = signAudioAsset('/audio/expired.mp3', pastExp, 'secret')
    expect(verifyAudioAsset('/audio/expired.mp3', pastExp, sig, 'secret', Number.NaN)).toBe(false)
    expect(verifyAudioAsset('/audio/expired.mp3', Number.MAX_SAFE_INTEGER + 10, sig, 'secret', now)).toBe(false)
  })

  it('rejects invalid prepareSpeechAudio limits, empty/oversized inputs, and pre-aborted signals', async () => {
    await expect(prepareSpeechAudio(new Uint8Array(0))).rejects.toThrow(/upload limit or is empty/)
    await expect(prepareSpeechAudio(new Uint8Array(10), { maxBytes: 5 })).rejects.toThrow(/upload limit or is empty/)
    await expect(prepareSpeechAudio('not-bytes' as unknown as Uint8Array)).rejects.toThrow(/uploaded bytes/)
    await expect(prepareSpeechAudio(new Uint8Array(4), { maxDurationSeconds: 0 })).rejects.toThrow(/Invalid speech audio limits/)
    await expect(prepareSpeechAudio(new Uint8Array(4), { maxDurationSeconds: 3601 })).rejects.toThrow(/Invalid speech audio limits/)
    await expect(prepareSpeechAudio(new Uint8Array(4), { timeoutMs: Number.NaN })).rejects.toThrow(/Invalid speech audio limits/)

    const ac = new AbortController()
    ac.abort(new Error('cancelled-early'))
    await expect(prepareSpeechAudio(new Uint8Array([1, 2, 3, 4]), { signal: ac.signal })).rejects.toThrow('cancelled-early')
  })
})

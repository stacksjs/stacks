import { describe, expect, it } from 'bun:test'
import {
  assertAudioPlanExecutable,
  audio,
  audioAssetHeaders,
  audioContentType,
  audioFileResponse,
  audioResponseHeaders,
  createProtectedAudioPlaylist,
  createWaveform,
  negotiateAudioOutput,
  normalizeTranscript,
  parseAudioByteRange,
  recommendAudioBitrate,
  signAudioAsset,
  verifyAudioAsset,
} from '../src/index'

describe('audio deep edge cases', () => {
  it('parses HTTP byte ranges including open-ended, suffix, clamped, malformed, and unsatisfiable cases', () => {
    expect(parseAudioByteRange(null, 100)).toBeNull()
    expect(parseAudioByteRange('', 100)).toBeNull()
    expect(parseAudioByteRange('bytes=-', 100)).toBeNull()
    expect(parseAudioByteRange('items=0-10', 100)).toBeNull()
    expect(parseAudioByteRange('bytes=0-10', 0)).toBe('unsatisfiable')
    expect(parseAudioByteRange('bytes=100-120', 100)).toBe('unsatisfiable')
    expect(parseAudioByteRange('bytes=50-20', 100)).toBe('unsatisfiable')
    expect(parseAudioByteRange('bytes=-0', 100)).toBe('unsatisfiable')
    expect(parseAudioByteRange('bytes=0-9', 100)).toEqual({ start: 0, end: 9 })
    expect(parseAudioByteRange('bytes=90-500', 100)).toEqual({ start: 90, end: 99 })
    expect(parseAudioByteRange('bytes=80-', 100)).toEqual({ start: 80, end: 99 })
    expect(parseAudioByteRange('bytes=-25', 100)).toEqual({ start: 75, end: 99 })
    expect(parseAudioByteRange('bytes=-500', 100)).toEqual({ start: 0, end: 99 })
  })

  it('serves audioFileResponse with 200, 206, 304, 404, 416, and HEAD semantics', async () => {
    const payload = new Blob(['0123456789'])

    const missing = await audioFileResponse('/nonexistent/audio-file-xyz.mp3')
    expect(missing.status).toBe(404)

    const full = await audioFileResponse(payload, new Request('https://example.com/a.mp3'), { name: 'track.mp3', etag: 'v1' })
    expect(full.status).toBe(200)
    expect(full.headers.get('Content-Type')).toBe('audio/mpeg')
    expect(full.headers.get('ETag')).toBe('"v1"')
    expect(await full.text()).toBe('0123456789')

    const notMod = await audioFileResponse(payload, new Request('https://example.com/a.mp3', { headers: { 'If-None-Match': '"other", "v1"' } }), { name: 'track.mp3', etag: 'v1' })
    expect(notMod.status).toBe(304)

    const partial = await audioFileResponse(payload, new Request('https://example.com/a.mp3', { headers: { Range: 'bytes=2-5' } }), { name: 'track.mp3' })
    expect(partial.status).toBe(206)
    expect(partial.headers.get('Content-Range')).toBe('bytes 2-5/10')
    expect(await partial.text()).toBe('2345')

    const headPartial = await audioFileResponse(payload, new Request('https://example.com/a.mp3', { method: 'HEAD', headers: { Range: 'bytes=0-3' } }), { name: 'track.mp3' })
    expect(headPartial.status).toBe(206)
    expect(headPartial.headers.get('Content-Length')).toBe('4')
    expect(await headPartial.text()).toBe('')

    const badRange = await audioFileResponse(payload, new Request('https://example.com/a.mp3', { headers: { Range: 'bytes=99-100' } }), { name: 'track.mp3' })
    expect(badRange.status).toBe(416)
    expect(badRange.headers.get('Content-Range')).toBe('bytes */10')

    expect(audioContentType('track.opus?v=2#t=10')).toBe('audio/ogg; codecs=opus')
    expect(audioContentType('unknown.xyz')).toBe('application/octet-stream')
    expect(audioAssetHeaders('live.m3u8', 10, undefined, true)['Cache-Control']).toBe('private, no-store')
  })

  it('validates AudioBuilder constraints, copy vs transcode planning, and Accept content negotiation', () => {
    expect(() => audio('a.mp3').generate()).toThrow(/inspection is required/)
    expect(() => audio('a.mp3').profile({ codec: 'mp3', container: 'mp3', duration: 0, sampleRate: 44100, channels: 2 })).toThrow(/duration must be positive/)
    expect(() => audio('a.mp3').output([])).toThrow(/formats are required/)
    expect(() => audio('a.mp3').loudness(-71)).toThrow(/between -70 and 0/)
    expect(() => audio('a.mp3').loudness(1)).toThrow(/between -70 and 0/)

    const plan = audio('song.mp3')
      .profile({ codec: 'mp3', container: 'mp3', duration: 120, sampleRate: 48000, channels: 2, bitrate: 192000 })
      .output(['opus', 'mp3', 'mp3'])
      .content('music')
      .loudness(-14)
      .runtime({ encoder: false, codecs: [] })
      .generate()

    expect(plan.outputs).toHaveLength(2)
    expect(plan.outputs.find(o => o.format === 'mp3')?.action).toBe('copy')
    expect(plan.outputs.find(o => o.format === 'mp3')?.available).toBe(true)
    expect(plan.outputs.find(o => o.format === 'opus')?.available).toBe(false)
    expect(() => assertAudioPlanExecutable(plan)).toThrow(/opus/)

    // Caps recommended bitrate at source bitrate and floors at 32kbps
    expect(recommendAudioBitrate('opus', { codec: 'pcm_s16le', container: 'wav', duration: 10, sampleRate: 16000, channels: 1, bitrate: 40000 }, 'speech')).toBe(32000)

    const negotiated = negotiateAudioOutput(plan.outputs, 'audio/ogg;q=1.0, audio/mpeg;q=0.5')
    // opus is unavailable, so mp3 is chosen
    expect(negotiated?.format).toBe('mp3')
    expect(negotiateAudioOutput(plan.outputs, 'audio/flac')).toBeUndefined()
  })

  it('sanitizes WebVTT transcripts, normalizes waveforms with NaN/out-of-range samples, and rejects header/HLS injection', async () => {
    expect(() => createWaveform([], 44100)).toThrow()
    expect(() => createWaveform([new Float32Array([0, 1]), new Float32Array([0])], 44100)).toThrow(/equal lengths/)
    const wf = createWaveform([new Float32Array([Number.NaN, 5, -5, 0.25])], 48000, 2, 2)
    expect(wf.peaks[0]).toEqual([0, 1, -1, 0.25])

    expect(() => normalizeTranscript('   ', [])).toThrow(/language is required/)
    expect(() => normalizeTranscript('en', [{ startTime: 2, endTime: 1, text: 'bad' }])).toThrow(/Invalid transcript segment/)
    expect(() => normalizeTranscript('en', [{ startTime: 0, endTime: 2, text: 'a' }, { startTime: 1, endTime: 3, text: 'overlap' }])).toThrow(/Invalid transcript segment/)
    expect(() => normalizeTranscript('en', [{ startTime: 0, endTime: 1, text: 'a', confidence: 1.5 }])).toThrow(/confidence/)

    const tr = normalizeTranscript(' EN ', [{ startTime: 0, endTime: 3661.5, text: 'a --> b\n\nc', speaker: 'Bob<script>\n' }])
    expect(tr.language).toBe('en')
    expect(tr.vtt).toContain('00:00:00.000 --> 01:01:01.500')
    expect(tr.vtt).toContain('<v Bobscript>a —> b\nc')

    expect(() => audioResponseHeaders(10, 'bad"etag', 'audio/mpeg')).toThrow(/Invalid audio response header/)
    expect(() => audioResponseHeaders(10, 'ok', 'audio/mpeg\r\nX-Injected: 1')).toThrow(/Invalid audio response header/)

    const now = 1_700_000_000_000
    const exp = Math.floor(now / 1000) + 60
    const sig = signAudioAsset('/audio/1.mp3', exp, 'super-secret')
    expect(verifyAudioAsset('/audio/1.mp3', exp, sig, 'super-secret', now)).toBe(true)
    expect(verifyAudioAsset('/audio/1.mp3', exp, `${sig}extra`, 'super-secret', now)).toBe(false)
    expect(verifyAudioAsset('/audio/1.mp3', Math.floor(now / 1000), sig, 'super-secret', now)).toBe(false)
    expect(verifyAudioAsset('/audio/1.mp3', exp + 0.5, sig, 'super-secret', now)).toBe(false)

    await expect(createProtectedAudioPlaylist([])).rejects.toThrow(/requires segments/)
    await expect(createProtectedAudioPlaylist([{ uri: 'seg.ts', duration: 2, data: new Uint8Array([1, 2]) }], { key: new Uint8Array(8), keyUri: 'https://k' })).rejects.toThrow(/16 bytes/)
    await expect(createProtectedAudioPlaylist([{ uri: 'seg"bad.ts', duration: 2, data: new Uint8Array([1]) }])).rejects.toThrow(/Invalid audio segment/)

    const hls = await createProtectedAudioPlaylist(
      [{ uri: 'seg0.ts', duration: 4.5, data: new Uint8Array([1, 2, 3, 4]) }],
      { key: new Uint8Array(16).fill(7), keyUri: 'https://keys.example.com/1' },
    )
    expect(hls.encrypted).toBe(true)
    expect(hls.playlist).toContain('#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example.com/1",IV=0x00000000000000000000000000000000')
    expect(hls.files['seg0.ts']?.byteLength).toBe(16) // AES-CBC PKCS#7 padded
  })
})

import { describe, expect, it } from 'bun:test'
import {
  createDashManifest,
  createHlsMaster,
  createPreviewVtt,
  deriveVideoLadder,
  isFaststart,
  parseByteRange,
  signVideoAsset,
  verifyVideoAsset,
  video,
  videoAssetHeaders,
  videoResponseHeaders,
  webReadyProblems,
} from '../src/index'

describe('video hardening edge cases', () => {
  it('validates deriveVideoLadder bounds, portrait aspect ratios, and non-finite bitrates', () => {
    const base = { width: 1080, height: 1920, duration: 45, frameRate: 60, container: 'mp4' as const, videoCodec: 'h264' as const, audioCodec: 'aac' as const }

    expect(() => deriveVideoLadder(base, 0)).toThrow(/ladder height must be positive/)
    expect(() => deriveVideoLadder(base, -720)).toThrow(/ladder height must be positive/)
    expect(() => deriveVideoLadder(base, Number.NaN)).toThrow(/ladder height must be positive/)
    expect(() => deriveVideoLadder(base, Number.POSITIVE_INFINITY)).toThrow(/ladder height must be positive/)

    const portraitLadder = deriveVideoLadder({ ...base, videoBitrate: Number.NaN }, 720)
    expect(portraitLadder.length).toBeGreaterThan(0)
    for (const r of portraitLadder) {
      expect(r.width % 2).toBe(0)
      expect(r.height % 2).toBe(0)
      expect(r.width).toBeLessThanOrEqual(base.width)
      expect(r.height).toBeLessThanOrEqual(base.height)
      expect(Number.isFinite(r.videoBitrate)).toBe(true)
      expect(r.videoBitrate).toBeGreaterThanOrEqual(250_000)
    }
  })

  it('prevents HLS master URI injection, validates preview VTT sprites, headers, and asset signatures', () => {
    const plan = video('clip.mp4')
      .profile({ width: 1280, height: 720, duration: 20, frameRate: 30, container: 'mp4', videoCodec: 'h264', audioCodec: 'aac' })
      .ladder(720)
      .generate()

    expect(() => createHlsMaster(plan, r => `${r.name}.m3u8\n#EXT-X-KEY:METHOD=NONE`)).toThrow(/Invalid HLS rendition URI/)
    expect(() => createHlsMaster(plan, r => `${r.name}.m3u8\r\nInjected`)).toThrow(/Invalid HLS rendition URI/)

    expect(() => createPreviewVtt([{ startTime: 0, endTime: 5, uri: 'sprites.jpg', x: -1, y: 0, width: 160, height: 90 }])).toThrow(/sprite bounds/)
    expect(() => createPreviewVtt([{ startTime: 0, endTime: 5, uri: 'sprites.jpg', x: 0, y: 0, width: 0, height: 90 }])).toThrow(/sprite bounds/)
    expect(() => createPreviewVtt([{ startTime: 0, endTime: 5, uri: 'sprites.jpg', x: Number.NaN, y: 0, width: 160, height: 90 }])).toThrow(/sprite bounds/)

    const vtt = createPreviewVtt([{ startTime: 0, endTime: 5, uri: 'sprites.jpg', x: 0, y: 0, width: 160, height: 90 }])
    expect(vtt).toContain('sprites.jpg#xywh=0,0,160,90')

    expect(() => videoResponseHeaders(-1, 'etag', 'video/mp4')).toThrow(/Invalid video response header/)
    expect(() => videoResponseHeaders(Number.NaN, 'etag', 'video/mp4')).toThrow(/Invalid video response header/)
    expect(() => videoAssetHeaders('clip.mp4', 100, 'bad"etag')).toThrow(/Invalid video asset header/)
    expect(() => videoAssetHeaders('clip.mp4', 100, 'ok\r\nX-Evil: 1')).toThrow(/Invalid video asset header/)
    expect(() => videoAssetHeaders('clip.mp4', 100, 'ok', false, 'public\r\nX-Evil: 1')).toThrow(/Invalid video asset header/)
    expect(() => videoAssetHeaders('clip.mp4', -10)).toThrow(/Invalid video asset byte length/)

    const now = 1_700_000_000_000
    const pastExp = Math.floor(now / 1000) - 30
    const sig = signVideoAsset('/video/1.mp4', pastExp, 'secret')
    expect(verifyVideoAsset('/video/1.mp4', pastExp, sig, 'secret', Number.NaN)).toBe(false)
    expect(verifyVideoAsset('/video/1.mp4', Number.MAX_SAFE_INTEGER + 10, sig, 'secret', now)).toBe(false)
  })

  it('rejects non-positive/non-finite DASH variant dimensions and sanitizes non-finite numeric fields', () => {
    expect(() => createDashManifest([{ width: 0, height: 720 }])).toThrow(/positive width and height/)
    expect(() => createDashManifest([{ width: 1280, height: -720 }])).toThrow(/positive width and height/)
    expect(() => createDashManifest([{ width: Number.NaN, height: 720 }])).toThrow(/positive width and height/)
    expect(() => createDashManifest([{ width: 1280, height: Number.POSITIVE_INFINITY }])).toThrow(/positive width and height/)

    const mpd = createDashManifest(
      [{ width: 1280, height: 720, bandwidth: Number.NaN, frameRate: Number.POSITIVE_INFINITY, videoCodec: 'h264', audioCodec: 'aac' }],
      { duration: Number.POSITIVE_INFINITY, segmentDuration: Number.NaN, timescale: Number.NaN, audioBitrate: Number.NaN },
    )
    expect(mpd).not.toContain('NaN')
    expect(mpd).not.toContain('Infinity')
    expect(mpd).not.toContain('mediaPresentationDuration=')
    expect(mpd).not.toContain('frameRate=')
    expect(mpd).toContain('timescale="1000"')
    expect(mpd).toContain('duration="4000"')
    expect(mpd).toContain('bandwidth="1000000"')
    expect(mpd).toContain('bandwidth="128000"')
  })

  it('hardens parseByteRange, 64-bit box header checks in isFaststart, and webReadyProblems limits', () => {
    expect(parseByteRange('bytes=0-10', 0)).toBe('unsatisfiable')
    expect(parseByteRange('bytes=0-10', -5)).toBe('unsatisfiable')
    expect(parseByteRange('bytes=0-10', Number.NaN)).toBe('unsatisfiable')
    expect(parseByteRange('bytes=0-10', Number.POSITIVE_INFINITY)).toBe('unsatisfiable')
    expect(parseByteRange('bytes=0-', Number.POSITIVE_INFINITY)).toBe('unsatisfiable')
    expect(parseByteRange('bytes=0-10', 10.5)).toBe('unsatisfiable')

    // Malformed 64-bit extended box with size=12 (< 16 header bytes) whose payload bytes 12..15 spell 'moov'
    const craft = new Uint8Array(24)
    const view = new DataView(craft.buffer)
    view.setUint32(0, 1, false) // size=1 => 64-bit extended size
    craft.set([0x66, 0x74, 0x79, 0x70], 4) // 'ftyp'
    view.setBigUint64(8, 12n, false) // invalid size < 16
    craft.set([0x6D, 0x6F, 0x6F, 0x76], 16) // 'moov' right at offset 12+4
    expect(isFaststart(craft)).toBe(false)

    // NaN limits must not silently disable dimension checks; non-finite video dims must be flagged
    const problemsNaNLimit = webReadyProblems(
      { format: 'mp4', videoCodec: 'h264', audioCodec: 'aac', hasAudio: true, width: 3840, height: 2160 },
      true,
      { maxLongEdge: Number.NaN, maxShortEdge: Number.NaN },
    )
    expect(problemsNaNLimit).toContain('size 3840x2160')

    const problemsInfDim = webReadyProblems(
      { format: 'mp4', videoCodec: 'h264', audioCodec: 'aac', hasAudio: true, width: Number.POSITIVE_INFINITY, height: 720 },
      true,
    )
    expect(problemsInfDim).toContain('size Infinityx720')
  })
})

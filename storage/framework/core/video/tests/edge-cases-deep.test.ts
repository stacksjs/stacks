import { describe, expect, it } from 'bun:test'
import { createDashManifest, rfc6381AudioCodec, rfc6381CodecString, rfc6381VideoCodec } from '../src/dash'

describe('@stacksjs/video MPEG-DASH & RFC 6381 edge cases', () => {
  it('maps known video/audio codecs case-insensitively and passes unknown codecs through verbatim', () => {
    expect(rfc6381VideoCodec('H264')).toBe('avc1.640028')
    expect(rfc6381VideoCodec('  hevc  ')).toBe('hvc1.1.6.L93.B0')
    expect(rfc6381VideoCodec('av1')).toBe('av01.0.04M.08')
    expect(rfc6381VideoCodec('vp9')).toBe('vp09.00.10.08')
    expect(rfc6381VideoCodec('avc1.4D401F')).toBe('avc1.4D401F')

    expect(rfc6381AudioCodec('AAC')).toBe('mp4a.40.2')
    expect(rfc6381AudioCodec('opus')).toBe('opus')
    expect(rfc6381AudioCodec('flac')).toBe('fLaC')
    expect(rfc6381AudioCodec('custom-audio')).toBe('custom-audio')

    expect(rfc6381CodecString('h264', 'aac')).toBe('avc1.640028,mp4a.40.2')
    expect(rfc6381CodecString('vp9')).toBe('vp09.00.10.08')
    expect(rfc6381CodecString(undefined, 'opus')).toBe('opus')
    expect(rfc6381CodecString()).toBe('')
  })

  it('rejects empty variant arrays', () => {
    expect(() => createDashManifest([])).toThrow(TypeError)
  })

  it('escapes XML special characters in IDs, baseUrl, profiles, and language attributes', () => {
    const mpd = createDashManifest(
      [
        {
          id: '1080p&"high"<>',
          width: 1920,
          height: 1080,
          bandwidth: 4_500_000,
          frameRate: 29.970029,
          videoCodec: 'vp9',
          audioCodec: 'opus',
          baseUrl: 'https://cdn.example.test/video?a=1&b=2',
        },
      ],
      {
        duration: 3661.5,
        baseUrl: 'https://cdn.example.test/root/?x=1&y="2"',
        audioLanguage: 'en<US>',
      },
    )

    expect(mpd).toContain('mediaPresentationDuration="PT1H1M1.5S"')
    expect(mpd).toContain('mimeType="video/webm"')
    expect(mpd).toContain('mimeType="audio/webm"')
    expect(mpd).toContain('id="1080p&amp;&quot;high&quot;&lt;&gt;"')
    expect(mpd).toContain('frameRate="29.97"')
    expect(mpd).toContain('<BaseURL>https://cdn.example.test/root/?x=1&amp;y=&quot;2&quot;</BaseURL>')
    expect(mpd).toContain('<BaseURL>https://cdn.example.test/video?a=1&amp;b=2</BaseURL>')
    expect(mpd).toContain('lang="en&lt;US&gt;"')
  })

  it('omits mediaPresentationDuration on dynamic/live manifests and handles zero/negative/NaN durations safely', () => {
    const live = createDashManifest(
      [{ width: 1280, height: 720, videoCodec: 'h264' }],
      { type: 'dynamic', duration: 120, minBufferTime: -5, includeAudio: false },
    )
    expect(live).toContain('type="dynamic"')
    expect(live).not.toContain('mediaPresentationDuration=')
    expect(live).toContain('minBufferTime="PT0S"')
    expect(live).not.toContain('contentType="audio"')

    const badDur = createDashManifest(
      [{ width: 640, height: 360 }],
      { duration: Number.NaN, segmentDuration: 0 },
    )
    expect(badDur).not.toContain('mediaPresentationDuration=')
    expect(badDur).toContain('duration="1"')
  })
})

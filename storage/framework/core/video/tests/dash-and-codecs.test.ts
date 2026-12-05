import { describe, expect, test } from 'bun:test'
import { createDashManifest, createHlsMaster, rfc6381CodecString, video } from '../src'

describe('RFC 6381 HLS codecs & DASH MPD generator', () => {
  const baseProfile = {
    width: 1920,
    height: 1080,
    duration: 125.5,
    frameRate: 30,
    container: 'mp4' as const,
    videoCodec: 'h264' as const,
    audioCodec: 'aac' as const,
    hasAudio: true,
  }

  test('rfc6381CodecString maps H.264, HEVC, AV1, VP9, AAC, Opus properly', () => {
    expect(rfc6381CodecString('h264', 'aac')).toBe('avc1.640028,mp4a.40.2')
    expect(rfc6381CodecString('h265', 'aac')).toBe('hvc1.1.6.L93.B0,mp4a.40.2')
    expect(rfc6381CodecString('av1', 'aac')).toBe('av01.0.04M.08,mp4a.40.2')
    expect(rfc6381CodecString('vp9', 'opus')).toBe('vp09.00.10.08,opus')
    expect(rfc6381CodecString('h264')).toBe('avc1.640028')
  })

  test('createHlsMaster emits RFC 6381 CODECS for H.264/AAC, HEVC, AV1, and VP9/Opus', () => {
    const h264Plan = video('demo.mp4').profile(baseProfile).output(['mp4']).generate()
    const h264Master = createHlsMaster(h264Plan, r => `${r.name}.m3u8`)
    expect(h264Master).toContain('CODECS="avc1.640028,mp4a.40.2"')
    expect(h264Master).not.toContain('CODECS="h264,aac"')

    const vp9Plan = video('demo.webm').profile({ ...baseProfile, container: 'webm', videoCodec: 'vp9', audioCodec: 'opus' }).output(['webm']).generate()
    const vp9Master = createHlsMaster(vp9Plan, r => `${r.name}.m3u8`)
    expect(vp9Master).toContain('CODECS="vp09.00.10.08,opus"')

    const hevcPlan = { ...h264Plan, outputs: [{ ...h264Plan.outputs[0]!, videoCodec: 'h265' as const, audioCodec: 'aac' as const }] }
    expect(createHlsMaster(hevcPlan, r => `${r.name}.m3u8`)).toContain('CODECS="hvc1.1.6.L93.B0,mp4a.40.2"')

    const av1Plan = { ...h264Plan, outputs: [{ ...h264Plan.outputs[0]!, videoCodec: 'av1' as const, audioCodec: 'aac' as const }] }
    expect(createHlsMaster(av1Plan, r => `${r.name}.m3u8`)).toContain('CODECS="av01.0.04M.08,mp4a.40.2"')
  })

  test('createDashManifest builds a valid MPEG-DASH .mpd from a VideoPlan', () => {
    const plan = video('demo.mp4').profile(baseProfile).ladder(720).output(['mp4']).generate()
    const mpd = createDashManifest(plan, { baseUrl: 'https://cdn.example.com/v/' })

    expect(mpd).toStartWith('<?xml version="1.0" encoding="UTF-8"?>')
    expect(mpd).toContain('xmlns="urn:mpeg:dash:schema:mpd:2011"')
    expect(mpd).toContain('mediaPresentationDuration="PT2M5.5S"')
    expect(mpd).toContain('<BaseURL>https://cdn.example.com/v/</BaseURL>')
    expect(mpd).toContain('contentType="video" mimeType="video/mp4"')
    expect(mpd).toContain('codecs="avc1.640028"')
    expect(mpd).toContain('width="1280" height="720"')
    expect(mpd).toContain('contentType="audio" mimeType="audio/mp4"')
    expect(mpd).toContain('codecs="mp4a.40.2"')
    expect(mpd).toContain('<SegmentTemplate')
    expect(mpd).toContain('</MPD>')
  })

  test('createDashManifest builds a valid .mpd from explicit variant descriptors and BaseURLs', () => {
    const mpd = createDashManifest([
      { id: 'v360', width: 640, height: 360, frameRate: 30, bandwidth: 800_000, videoCodec: 'vp9', baseUrl: 'v360.webm' },
      { id: 'v720', width: 1280, height: 720, frameRate: 30, bandwidth: 2_400_000, videoCodec: 'vp9', baseUrl: 'v720.webm' },
    ], {
      duration: 60,
      audioCodec: 'opus',
      audioBitrate: 96_000,
      audioBaseUrl: 'audio.webm',
      audioLanguage: 'en',
    })

    expect(mpd).toContain('mediaPresentationDuration="PT1M0S"')
    expect(mpd).toContain('mimeType="video/webm"')
    expect(mpd).toContain('codecs="vp09.00.10.08"')
    expect(mpd).toContain('<BaseURL>v720.webm</BaseURL>')
    expect(mpd).toContain('mimeType="audio/webm" lang="en"')
    expect(mpd).toContain('codecs="opus"')
    expect(mpd).toContain('<BaseURL>audio.webm</BaseURL>')
  })
})

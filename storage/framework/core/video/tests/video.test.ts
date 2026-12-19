import { describe, expect, test } from 'bun:test'
import { assertVideoPlanExecutable, createHlsMaster, createPreviewVtt, createProtectedVideoPlaylist, deriveVideoLadder, signVideoAsset, verifyVideoAsset, video, videoAssetHeaders } from '../src'
const profile = { width: 1920, height: 1080, duration: 120, frameRate: 30, container: 'mp4' as const, videoCodec: 'h264', audioCodec: 'aac', hasAudio: true }
describe('@stacksjs/video', () => {
  test('creates distinct ladders without upscaling', () => expect(deriveVideoLadder(profile).map(value => value.height)).toEqual([240, 360, 480, 540, 720, 1080]))
  test('fails early when encoders are unavailable', () => { const plan = video('demo.mp4').profile(profile).generate(); expect(plan.outputs[1]).toMatchObject({ action: 'transcode', available: false }); expect(() => assertVideoPlanExecutable(plan)).toThrow(/unavailable/) })
  test('emits HLS metadata and preview VTT', () => { const plan = video('demo.mp4').profile(profile).output(['mp4']).runtime({ videoEncoder: true, audioEncoder: true, videoCodecs: ['h264'], audioCodecs: ['aac'] }).generate(); expect(createHlsMaster(plan, item => `${item.name}.m3u8`)).toContain('RESOLUTION=1920x1080'); expect(createPreviewVtt([{ startTime: 0, endTime: 10, uri: 'sprite.jpg', x: 0, y: 0, width: 160, height: 90 }])).toContain('#xywh=0,0,160,90') })
  test('encrypts HLS segments and protects manifest caching', async () => { const source = new Uint8Array([1, 2, 3]); const result = await createProtectedVideoPlaylist([{ uri: 'one.m4s', duration: 4, data: source }], { key: new Uint8Array(16).fill(4), keyUri: '/keys/video' }); expect(result.files['one.m4s']).not.toEqual(source); expect(result.playlist).toContain('METHOD=AES-128'); expect(videoAssetHeaders('master.m3u8', undefined, undefined, true)['Cache-Control']).toBe('private, no-store') })

  test('accepts its own signature and rejects a tampered or expired one', () => { const expires = 2000; const signature = signVideoAsset('/demo.mp4', expires, 'secret'); expect(verifyVideoAsset('/demo.mp4', expires, signature, 'secret', 1000)).toBe(true); expect(verifyVideoAsset('/other.mp4', expires, signature, 'secret', 1000)).toBe(false); expect(verifyVideoAsset('/demo.mp4', expires, signature, 'secret', 2_000_000)).toBe(false); expect(verifyVideoAsset('/demo.mp4', 1.5, signature, 'secret', 1000)).toBe(false) })

  // timingSafeEqual throws on a length mismatch instead of returning false, so
  // a short signature must be turned away by the length check ahead of it. A
  // reordering that looks equivalent turns a denied request into a 500.
  test('rejects a wrong-length signature without throwing', () => { const expires = 2000; expect(() => verifyVideoAsset('/demo.mp4', expires, 'short', 'secret', 1000)).not.toThrow(); expect(verifyVideoAsset('/demo.mp4', expires, 'short', 'secret', 1000)).toBe(false) })
})

test('rejects duplicate HLS segment names before a later file replaces the first', async () => {
  await expect(createProtectedVideoPlaylist([
    { uri: 'clip.m4s', duration: 2, data: Uint8Array.of(1) },
    { uri: 'clip.m4s', duration: 3, data: Uint8Array.of(2) },
  ])).rejects.toThrow(/duplicate/i)
})

test('fits odd source dimensions and odd ladder limits without losing the top rendition', () => {
  const input = { width: 321, height: 181, duration: 5, frameRate: 30, container: 'mp4', videoCodec: 'h264' } as const
  expect(deriveVideoLadder(input)).toMatchObject([{ name: '180p', width: 320, height: 180 }])
  expect(deriveVideoLadder({ ...input, width: 1920, height: 1080 }, 719).at(-1)?.height).toBe(718)
})

test('keeps HLS segment names that match object prototype properties', async () => {
  const segment = { uri: '__proto__', duration: 4, data: new Uint8Array([1, 2]) }
  const { files } = await createProtectedVideoPlaylist([segment])
  expect(Object.keys(files)).toEqual([segment.uri])
  expect(files[segment.uri]).toEqual(segment.data)
  await expect(createProtectedVideoPlaylist([segment, segment])).rejects.toThrow(/duplicate/i)
})

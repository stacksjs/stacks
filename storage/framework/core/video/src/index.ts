import { createHmac, timingSafeEqual } from 'node:crypto'
import { rfc6381CodecString } from './dash'

export type VideoContainer = 'mp4' | 'webm'
export type StreamingFormat = 'hls' | 'dash'
export type VideoCodec = 'h264' | 'h265' | 'vp8' | 'vp9' | 'av1' | 'mpeg1' | 'mpeg2' | 'mpeg4' | 'theora' | 'mjpeg' | 'prores' | 'dnxhd' | 'unknown'
export type VideoAudioCodec = 'aac' | 'mp3' | 'opus' | 'vorbis' | 'flac' | 'alac' | 'ac3' | 'eac3' | 'dts' | 'pcm_s16le' | 'pcm_s16be' | 'pcm_s24le' | 'pcm_s24be' | 'pcm_s32le' | 'pcm_s32be' | 'pcm_f32le' | 'pcm_f32be' | 'pcm_f64le' | 'pcm_f64be' | 'pcm_mulaw' | 'pcm_alaw' | 'unknown'
// eslint-disable-next-line ts/no-empty-object-type
export type VideoCodecName = VideoCodec | (string & {})
// eslint-disable-next-line ts/no-empty-object-type
export type VideoAudioCodecName = VideoAudioCodec | (string & {})
export type VideoOutputAction = 'copy' | 'transcode'
export type VideoContentType =
  | 'video/mp4'
  | 'video/webm'
  | 'application/vnd.apple.mpegurl'
  | 'application/dash+xml'
  | 'video/mp2t'
  | 'video/iso.segment'
  | 'text/vtt'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})
export interface VideoProfile { width: number, height: number, duration: number, frameRate: number, container: VideoContainer, videoCodec: VideoCodec, audioCodec?: VideoAudioCodec, videoBitrate?: number, hasAudio?: boolean, hdr?: boolean }
export interface VideoRendition { name: string, width: number, height: number, frameRate: number, videoBitrate: number, audioBitrate: number }
export interface VideoCapabilities { videoEncoder: boolean, audioEncoder: boolean, videoCodecs: readonly VideoCodecName[], audioCodecs: readonly VideoAudioCodecName[] }
export interface VideoOutput { container: VideoContainer, videoCodec: VideoCodec, audioCodec?: VideoAudioCodec, action: VideoOutputAction, available: boolean, reason?: string }
export interface VideoPlan { source: string, profile: VideoProfile, renditions: VideoRendition[], outputs: VideoOutput[], streaming: StreamingFormat[], segmentDuration: number, keyframeInterval: number }
export type VideoProcessOptions = import('ts-videos/delivery-pipeline').VideoDeliveryPipelineOptions
export type ProcessedVideoDelivery = import('ts-videos/delivery-pipeline').VideoDeliveryPipelineResult
export interface PreviewCue { startTime: number, endTime: number, uri: string, x?: number, y?: number, width?: number, height?: number }
const edges = [240, 360, 480, 540, 720, 1080, 1440, 2160]
const even = (value: number): number => Math.max(2, Math.round(value / 2) * 2)

function validate(profile: VideoProfile): void {
  for (const [name, value] of Object.entries({ width: profile.width, height: profile.height, duration: profile.duration, frameRate: profile.frameRate })) {
    if (!Number.isFinite(value) || value <= 0) throw new TypeError(`Video ${name} must be positive`)
  }
}

export function deriveVideoLadder(profile: VideoProfile, maximum?: number): VideoRendition[] {
  validate(profile)
  if (maximum !== undefined && (!Number.isFinite(maximum) || maximum <= 0))
    throw new TypeError('Video ladder height must be positive')

  const maxBitrate = profile.videoBitrate !== undefined && Number.isFinite(profile.videoBitrate) && profile.videoBitrate > 0 ? profile.videoBitrate : Infinity
  const short = Math.min(profile.width, profile.height)
  // Round the short edge down before scaling so an odd bound cannot remove
  // the top rendition or produce an encode larger than the requested limit.
  const limit = Math.floor(Math.min(short, maximum ?? short) / 2) * 2
  if (limit < 2)
    throw new TypeError('Video ladder requires a short edge of at least two pixels')

  const targets = edges.filter(edge => edge <= limit); if (!targets.includes(limit)) targets.push(limit)
  return [...new Set(targets)].sort((a, b) => a - b).map((edge) => {
    const scale = edge / short
    const width = Math.min(even(profile.width * scale), Math.floor(profile.width / 2) * 2)
    const height = Math.min(even(profile.height * scale), Math.floor(profile.height / 2) * 2)
    const rate = Math.round(width * height * Math.min(60, profile.frameRate) * 0.075 * (profile.frameRate > 30 ? Math.min(2, profile.frameRate / 30) : 1) * (profile.hdr ? 1.25 : 1) / 1000) * 1000
    return { name: `${edge}p`, width, height, frameRate: profile.frameRate, videoBitrate: Math.max(250_000, Math.min(maxBitrate, rate)), audioBitrate: profile.hasAudio === false ? 0 : width >= 1280 ? 192_000 : 128_000 }
  }).filter((item, index, all) => item.width <= profile.width && item.height <= profile.height && all.findIndex(value => value.width === item.width && value.height === item.height) === index)
}

export class VideoBuilder {
  private inspected?: VideoProfile
  private formats: VideoContainer[] = ['mp4', 'webm']
  private streams: StreamingFormat[] = ['hls', 'dash']
  private maximum?: number
  private capabilities: VideoCapabilities = { videoEncoder: false, audioEncoder: false, videoCodecs: [], audioCodecs: [] }
  constructor(private readonly source: string) {}
  profile(value: VideoProfile): this { validate(value); this.inspected = value; return this }
  ladder(value: 'auto' | number): this { if (value !== 'auto' && (!Number.isInteger(value) || value <= 0)) throw new TypeError('Video ladder height must be positive'); this.maximum = value === 'auto' ? undefined : value; return this }
  output(formats: readonly VideoContainer[]): this { if (!formats.length) throw new TypeError('Video formats are required'); this.formats = [...new Set(formats)]; return this }
  streaming(formats: readonly StreamingFormat[]): this { this.streams = [...new Set(formats)]; return this }
  runtime(value: VideoCapabilities): this { this.capabilities = value; return this }
  generate(): VideoPlan {
    if (!this.inspected) throw new Error('Video inspection is required; pass its profile with .profile()')

    const profile = this.inspected; const renditions = deriveVideoLadder(profile, this.maximum)
    const outputs = this.formats.map((container): VideoOutput => {
      const videoCodec = container === 'mp4' ? 'h264' : 'vp9'; const audioCodec = profile.hasAudio === false ? undefined : container === 'mp4' ? 'aac' : 'opus'
      const original = renditions.length === 1 && renditions[0]!.width === profile.width && renditions[0]!.height === profile.height
      const copy = original && profile.container === container && profile.videoCodec === videoCodec && (!audioCodec || profile.audioCodec === audioCodec)
      const available = copy || this.capabilities.videoEncoder && this.capabilities.videoCodecs.includes(videoCodec) && (!audioCodec || this.capabilities.audioEncoder && this.capabilities.audioCodecs.includes(audioCodec))
      return { container, videoCodec, audioCodec, action: copy ? 'copy' : 'transcode', available, reason: available ? undefined : `Native ${videoCodec}${audioCodec ? `/${audioCodec}` : ''} encoding is unavailable` }
    })
    const segmentDuration = profile.duration <= 30 ? 2 : profile.duration <= 600 ? 4 : 6
    return { source: this.source, profile, renditions, outputs, streaming: this.streams, segmentDuration, keyframeInterval: Math.max(1, Math.round(profile.frameRate * segmentDuration)) }
  }
  async process(options: VideoProcessOptions = {}): Promise<ProcessedVideoDelivery> { return processVideoPlan(this.generate(), options) }
}

export function video(source: string): VideoBuilder { return new VideoBuilder(source) }

export async function processVideoPlan(plan: VideoPlan, options: VideoProcessOptions = {}): Promise<ProcessedVideoDelivery> {
  assertVideoPlanExecutable(plan)
  const { createVideoDeliveryPipeline } = await import('ts-videos/delivery-pipeline')
  return createVideoDeliveryPipeline(plan.source, {
    source: plan.profile,
    renditions: plan.renditions,
    outputs: plan.outputs,
    streaming: plan.streaming,
    segmentDuration: plan.segmentDuration,
    keyframeInterval: plan.keyframeInterval,
  }, options)
}

export function assertVideoPlanExecutable(plan: VideoPlan): void {
  const missing = plan.outputs.filter(value => !value.available)
  if (missing.length) throw new Error(missing.map(value => `${value.container}: ${value.reason}`).join('; '))
}

export function createHlsMaster(plan: VideoPlan, uri: (rendition: VideoRendition) => string): string {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS']
  const output = plan.outputs.find(value => value.container === 'mp4') ?? plan.outputs[0]
  const videoCodec = output?.videoCodec ?? plan.profile.videoCodec
  const audioCodec = plan.profile.hasAudio === false ? undefined : (output?.audioCodec ?? plan.profile.audioCodec)
  const codecs = rfc6381CodecString(videoCodec, audioCodec)
  if (/[\r\n"]/.test(codecs))
    throw new TypeError('Invalid HLS codec string')

  for (const item of plan.renditions) {
    const targetUri = uri(item)
    if (/[\r\n]/.test(targetUri))
      throw new TypeError(`Invalid HLS rendition URI for ${item.name}`)

    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${item.videoBitrate + item.audioBitrate},AVERAGE-BANDWIDTH=${Math.round((item.videoBitrate + item.audioBitrate) * 0.9)},RESOLUTION=${item.width}x${item.height},FRAME-RATE=${item.frameRate.toFixed(3)},CODECS="${codecs}"`)
    lines.push(targetUri)
  }

  return `${lines.join('\n')}\n`
}

function time(seconds: number): string {
  const ms = Math.round(seconds * 1000)
  return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor(ms % 3600000 / 60000)).padStart(2, '0')}:${String(Math.floor(ms % 60000 / 1000)).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`
}

export function createPreviewVtt(cues: readonly PreviewCue[]): string {
  let end = 0
  const lines = ['WEBVTT', '']
  cues.forEach((cue, index) => {
    if (!Number.isFinite(cue.startTime) || !Number.isFinite(cue.endTime) || cue.startTime < end || cue.endTime <= cue.startTime)
      throw new TypeError(`Invalid preview cue ${index}`)
    if (/[\r\n]/.test(cue.uri))
      throw new TypeError(`Invalid preview cue URI at ${index}`)

    const sprite = [cue.x, cue.y, cue.width, cue.height].every(value => value !== undefined)

    if (sprite) {
      if (!Number.isFinite(cue.x!) || cue.x! < 0 || !Number.isFinite(cue.y!) || cue.y! < 0 || !Number.isFinite(cue.width!) || cue.width! <= 0 || !Number.isFinite(cue.height!) || cue.height! <= 0)
        throw new TypeError(`Invalid preview cue sprite bounds at ${index}`)
    }

    lines.push(`${time(cue.startTime)} --> ${time(cue.endTime)}`, sprite ? `${cue.uri}#xywh=${cue.x},${cue.y},${cue.width},${cue.height}` : cue.uri, '')
    end = cue.endTime
  })
  return lines.join('\n')
}

export function videoResponseHeaders(bytes: number, etag: string, contentType: VideoContentType): Record<string, string> {
  if (!Number.isSafeInteger(bytes) || bytes < 0 || /[\r\n"]/.test(etag) || /[\r\n]/.test(contentType))
    throw new TypeError('Invalid video response header value')

  return { 'Accept-Ranges': 'bytes', 'Content-Length': String(bytes), 'Content-Type': contentType, 'Cache-Control': 'public, max-age=31536000, immutable', 'ETag': `"${etag}"` }
}

export function signVideoAsset(path: string, expires: number, secret: string): string {
  return createHmac('sha256', secret).update(`${path}\n${expires}`).digest('base64url')
}

export function verifyVideoAsset(path: string, expires: number, signature: string, secret: string, now: number = Date.now()): boolean {
  if (!Number.isSafeInteger(expires) || !Number.isFinite(now) || expires * 1000 <= now)
    return false

  const expected = Buffer.from(signVideoAsset(path, expires, secret))
  const actual = Buffer.from(signature)

  // The length check has to come first: timingSafeEqual throws on a length
  // mismatch rather than returning false, and && short-circuits before it.
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

export interface VideoSegment { uri: string, duration: number, data: Uint8Array }
export interface VideoHlsProtection { key: Uint8Array, keyUri: string, iv?: (_index: number) => Uint8Array }
export interface ProtectedVideoPlaylist { playlist: string, files: Record<string, Uint8Array>, encrypted: boolean }

function sequenceIv(index: number): Uint8Array { const value = new Uint8Array(16); new DataView(value.buffer).setBigUint64(8, BigInt(index)); return value }
function hex(value: Uint8Array): string { return [...value].map(byte => byte.toString(16).padStart(2, '0')).join('') }

async function encryptAesWithKey(data: Uint8Array, cryptoKey: CryptoKey, iv: Uint8Array): Promise<Uint8Array> {
  if (iv.byteLength !== 16) throw new TypeError('HLS AES-128 keys and IVs must contain 16 bytes')

  const ivBytes = Uint8Array.from(iv); const dataBytes = Uint8Array.from(data)
  return new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv: ivBytes.buffer }, cryptoKey, dataBytes.buffer))
}

export async function createProtectedVideoPlaylist(segments: readonly VideoSegment[], protection?: VideoHlsProtection): Promise<ProtectedVideoPlaylist> {
  if (!segments.length) throw new TypeError('Video playlist requires segments')
  if (protection && /[\r\n"]/.test(protection.keyUri)) throw new TypeError('Invalid video key URI')

  const lines = ['#EXTM3U', '#EXT-X-VERSION:7', `#EXT-X-TARGETDURATION:${Math.ceil(Math.max(...segments.map(item => item.duration)))}`, '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-INDEPENDENT-SEGMENTS']; const files: Record<string, Uint8Array> = Object.create(null)
  let cryptoKey: CryptoKey | undefined

  if (protection) {
    if (protection.key.byteLength !== 16) throw new TypeError('HLS AES-128 keys and IVs must contain 16 bytes')

    const keyBytes = Uint8Array.from(protection.key)
    cryptoKey = await crypto.subtle.importKey('raw', keyBytes.buffer, { name: 'AES-CBC' }, false, ['encrypt'])
  }

  for (const [index, segment] of segments.entries()) {
    if (!Number.isFinite(segment.duration) || segment.duration <= 0 || /[\r\n"]/.test(segment.uri)) throw new TypeError(`Invalid video segment ${index}`)
    if (Object.hasOwn(files, segment.uri))
      throw new TypeError(`Duplicate video segment URI at ${index}`)

    let data = segment.data
    if (protection && cryptoKey) { const iv = protection.iv?.(index) ?? sequenceIv(index); data = await encryptAesWithKey(data, cryptoKey, iv); lines.push(`#EXT-X-KEY:METHOD=AES-128,URI="${protection.keyUri}",IV=0x${hex(iv)}`) }
    lines.push(`#EXTINF:${segment.duration.toFixed(6)},`, segment.uri); files[segment.uri] = data
  }

  lines.push('#EXT-X-ENDLIST', '')
  return { playlist: lines.join('\n'), files, encrypted: !!protection }
}
/**
 * Headers for a stored video asset. A manifest of protected media is never
 * stored; a protected media file is cached by the browser only (`private`):
 * a shared cache or CDN must not keep what the app's access check guards, and
 * one that does answered a `Range` probe with the whole file, which iOS Safari
 * refuses to play. `cacheControl` replaces the computed value.
 */
export function videoAssetHeaders(path: string, bytes?: number, etag?: string, protectedMedia = false, cacheControl?: string): Record<string, string> {
  if ((etag && /[\r\n"]/.test(etag)) || (cacheControl && /[\r\n]/.test(cacheControl)))
    throw new TypeError('Invalid video asset header value')
  if (bytes !== undefined && (!Number.isSafeInteger(bytes) || bytes < 0))
    throw new TypeError('Invalid video asset byte length')

  const manifest = /\.(?:m3u8|mpd|vtt)$/i.test(path.split(/[?#]/, 1)[0]!)
  const computed = manifest
    ? (protectedMedia ? 'private, no-store' : 'public, max-age=5, s-maxage=30')
    : (protectedMedia ? 'private, max-age=31536000, immutable' : 'public, max-age=31536000, immutable')
  const headers: Record<string, string> = { 'Accept-Ranges': 'bytes', 'Cache-Control': cacheControl || computed, 'X-Content-Type-Options': 'nosniff' }
  if (bytes !== undefined) headers['Content-Length'] = String(bytes)
  if (etag) headers.ETag = `"${etag}"`
  return headers
}

export { createDashManifest, rfc6381AudioCodec, rfc6381CodecString, rfc6381VideoCodec } from './dash'
export type { DashManifestOptions, DashVariant } from './dash'
export { parseByteRange, videoContentType, videoFileResponse } from './files'
export type { ByteRange, VideoFileResponseOptions } from './files'
export { inspectVideo } from './inspect'
export type { VideoInspection } from './inspect'
export { inspectVideoFile, isFaststart, webReadyProblems } from './upload'
export type { InspectedVideoFile, InspectVideoFileOptions, WebReadyLimits } from './upload'

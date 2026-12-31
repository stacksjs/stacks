import type { VideoAudioCodec, VideoCodec, VideoPlan, VideoRendition } from './index'

const RFC6381_VIDEO_CODECS: Record<string, string> = {
  h264: 'avc1.640028',
  avc: 'avc1.640028',
  avc1: 'avc1.640028',
  h265: 'hvc1.1.6.L93.B0',
  hevc: 'hvc1.1.6.L93.B0',
  hvc1: 'hvc1.1.6.L93.B0',
  av1: 'av01.0.04M.08',
  av01: 'av01.0.04M.08',
  vp9: 'vp09.00.10.08',
  vp09: 'vp09.00.10.08',
  vp8: 'vp08.00.10.08',
  mpeg4: 'mp4v.20.9',
}

const RFC6381_AUDIO_CODECS: Record<string, string> = {
  aac: 'mp4a.40.2',
  mp3: 'mp4a.40.34',
  opus: 'opus',
  vorbis: 'vorbis',
  flac: 'fLaC',
  alac: 'alac',
  ac3: 'ac-3',
  eac3: 'ec-3',
}

/**
 * Convert internal video/audio codec identifiers to RFC 6381 codec strings
 * suitable for HLS `CODECS="..."` and DASH `codecs="..."` attributes.
 */
export function rfc6381VideoCodec(codec: VideoCodec | string): string {
  const key = codec.trim().toLowerCase()
  return RFC6381_VIDEO_CODECS[key] ?? codec
}

export function rfc6381AudioCodec(codec: VideoAudioCodec | string): string {
  const key = codec.trim().toLowerCase()
  return RFC6381_AUDIO_CODECS[key] ?? codec
}

export function rfc6381CodecString(videoCodec?: VideoCodec | string, audioCodec?: VideoAudioCodec | string): string {
  const parts: string[] = []
  if (videoCodec)
    parts.push(rfc6381VideoCodec(videoCodec))
  if (audioCodec)
    parts.push(rfc6381AudioCodec(audioCodec))
  return parts.join(',')
}

export interface DashVariant {
  id?: string
  name?: string
  width: number
  height: number
  frameRate?: number
  bandwidth?: number
  videoBitrate?: number
  audioBitrate?: number
  codecs?: string
  videoCodec?: VideoCodec
  audioCodec?: VideoAudioCodec
  mimeType?: string
  baseUrl?: string
  initialization?: string
  media?: string
}

export interface DashManifestOptions {
  /** Media presentation duration in seconds. */
  duration?: number
  /** Segment duration in seconds (default 4). */
  segmentDuration?: number
  /** Minimum buffer time in seconds (default 2). */
  minBufferTime?: number
  /** MPD type: 'static' (VOD) or 'dynamic' (live). Default 'static'. */
  type?: 'static' | 'dynamic'
  /** MPD profile URN. */
  profiles?: string
  /** Optional top-level BaseURL. */
  baseUrl?: string
  /** Video MIME type (default 'video/mp4' or 'video/webm' for vp9/vp8). */
  mimeType?: string
  /** Audio MIME type (default 'audio/mp4' or 'audio/webm' for opus/vorbis). */
  audioMimeType?: string
  /** Video codec override when not specified on variants. */
  videoCodec?: VideoCodec
  /** Audio codec override when not specified on variants. */
  audioCodec?: VideoAudioCodec
  /** Audio bitrate in bps (used for the audio AdaptationSet). */
  audioBitrate?: number
  /** Audio language code (default 'und'). */
  audioLanguage?: string
  /** Include audio AdaptationSet (defaults to true when audioCodec or audioBitrate > 0 is present). */
  includeAudio?: boolean
  /** Resolve a representation URL (emits `<BaseURL>` per representation). */
  uri?: (variant: DashVariant, index: number) => string
  /** SegmentTemplate initialization pattern (e.g. `$RepresentationID$/init.mp4`). */
  initializationTemplate?: string
  /** SegmentTemplate media pattern (e.g. `$RepresentationID$/seg-$Number$.m4s`). */
  mediaTemplate?: string
  /** Audio representation URL or SegmentTemplate overrides. */
  audioBaseUrl?: string
  audioInitializationTemplate?: string
  audioMediaTemplate?: string
  /** SegmentTemplate timescale (default 1000). */
  timescale?: number
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function formatIsoDuration(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0
  const hours = Math.floor(safe / 3600)
  const minutes = Math.floor((safe % 3600) / 60)
  const secs = Number((safe % 60).toFixed(3))
  let out = 'PT'
  if (hours > 0)
    out += `${hours}H`
  if (minutes > 0 || hours > 0)
    out += `${minutes}M`
  out += `${secs}S`
  return out
}

function isVideoPlan(input: VideoPlan | readonly DashVariant[]): input is VideoPlan {
  return typeof input === 'object' && input !== null && !Array.isArray(input) && 'renditions' in input && 'profile' in input
}

/**
 * Generate an MPEG-DASH `.mpd` XML manifest from a `VideoPlan` or an array of `DashVariant` objects.
 */
export function createDashManifest(
  planOrVariants: VideoPlan | readonly DashVariant[],
  options: DashManifestOptions = {},
): string {
  let variants: DashVariant[]
  let duration = options.duration
  let segmentDuration = options.segmentDuration
  let defaultVideoCodec = options.videoCodec
  let defaultAudioCodec = options.audioCodec
  let defaultAudioBitrate = options.audioBitrate
  let hasAudio = options.includeAudio

  if (isVideoPlan(planOrVariants)) {
    const plan = planOrVariants
    const output = plan.outputs.find(v => v.container === 'mp4') ?? plan.outputs[0]
    defaultVideoCodec = defaultVideoCodec ?? output?.videoCodec ?? plan.profile.videoCodec
    defaultAudioCodec = defaultAudioCodec ?? (plan.profile.hasAudio === false ? undefined : (output?.audioCodec ?? plan.profile.audioCodec))
    duration = duration ?? plan.profile.duration
    segmentDuration = segmentDuration ?? plan.segmentDuration
    hasAudio = hasAudio ?? (plan.profile.hasAudio !== false && Boolean(defaultAudioCodec))
    variants = plan.renditions.map((rendition: VideoRendition) => ({
      id: rendition.name,
      name: rendition.name,
      width: rendition.width,
      height: rendition.height,
      frameRate: rendition.frameRate,
      videoBitrate: rendition.videoBitrate,
      audioBitrate: rendition.audioBitrate,
      videoCodec: defaultVideoCodec,
      audioCodec: defaultAudioCodec,
    }))

    if (defaultAudioBitrate === undefined) {
      const maxAudio = Math.max(0, ...plan.renditions.map(r => r.audioBitrate))
      if (maxAudio > 0)
        defaultAudioBitrate = maxAudio
    }
  }
  else {
    variants = [...planOrVariants]
    if (!variants.length)
      throw new TypeError('DASH manifest requires at least one variant')

    defaultVideoCodec = defaultVideoCodec ?? variants[0]?.videoCodec ?? 'h264'
    defaultAudioCodec = defaultAudioCodec ?? variants.find(v => v.audioCodec)?.audioCodec

    if (defaultAudioBitrate === undefined) {
      const bitrates = variants.map(v => v.audioBitrate ?? 0).filter(b => b > 0)
      if (bitrates.length)
        defaultAudioBitrate = Math.max(...bitrates)
    }

    hasAudio = hasAudio ?? Boolean(defaultAudioCodec || (defaultAudioBitrate && defaultAudioBitrate > 0))
  }

  if (!variants.length)
    throw new TypeError('DASH manifest requires at least one variant')

  for (const [index, variant] of variants.entries()) {
    if (!Number.isFinite(variant.width) || variant.width <= 0 || !Number.isFinite(variant.height) || variant.height <= 0)
      throw new TypeError(`DASH variant ${index} requires positive width and height`)
  }

  const rawSegDur = segmentDuration ?? 4
  const segDur = Number.isFinite(rawSegDur) && rawSegDur >= 0 ? rawSegDur : 4
  const minBufferTime = options.minBufferTime ?? Math.min(2, segDur)
  const mpdType = options.type === 'dynamic' ? 'dynamic' : 'static'
  const rawTimescale = options.timescale ?? 1000
  const timescale = Number.isFinite(rawTimescale) && rawTimescale > 0 ? Math.round(rawTimescale) : 1000
  const scaledSegDur = Math.max(1, Math.round(segDur * timescale))
  const isWebm = defaultVideoCodec === 'vp9' || defaultVideoCodec === 'vp8'
  const videoMimeType = options.mimeType ?? variants[0]?.mimeType ?? (isWebm ? 'video/webm' : 'video/mp4')
  const audioMimeType = options.audioMimeType ?? ((defaultAudioCodec === 'opus' || defaultAudioCodec === 'vorbis') ? 'audio/webm' : 'audio/mp4')

  const useTemplates = Boolean(options.initializationTemplate || options.mediaTemplate || (!options.uri && !variants.some(v => v.baseUrl)))
  const profiles = options.profiles ?? (useTemplates
    ? 'urn:mpeg:dash:profile:isoff-live:2011'
    : 'urn:mpeg:dash:profile:isoff-on-demand:2011')

  const mpdAttrs = [
    'xmlns="urn:mpeg:dash:schema:mpd:2011"',
    `type="${mpdType}"`,
    `profiles="${escapeXml(profiles)}"`,
    `minBufferTime="${formatIsoDuration(minBufferTime)}"`,
  ]
  if (mpdType === 'static' && duration !== undefined && Number.isFinite(duration) && duration > 0)
    mpdAttrs.push(`mediaPresentationDuration="${formatIsoDuration(duration)}"`)

  const maxWidth = Math.max(...variants.map(v => v.width))
  const maxHeight = Math.max(...variants.map(v => v.height))

  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<MPD ${mpdAttrs.join(' ')}>`,
  ]

  if (options.baseUrl)
    lines.push(`  <BaseURL>${escapeXml(options.baseUrl)}</BaseURL>`)

  lines.push('  <Period id="0" start="PT0S">')
  lines.push(`    <AdaptationSet id="0" contentType="video" mimeType="${escapeXml(videoMimeType)}" segmentAlignment="true" startWithSAP="1" maxWidth="${maxWidth}" maxHeight="${maxHeight}">`)

  if (useTemplates) {
    const initTpl = options.initializationTemplate ?? '$RepresentationID$/init.mp4'
    const mediaTpl = options.mediaTemplate ?? '$RepresentationID$/seg-$Number$.m4s'
    lines.push(`      <SegmentTemplate timescale="${timescale}" duration="${scaledSegDur}" initialization="${escapeXml(initTpl)}" media="${escapeXml(mediaTpl)}" startNumber="1"/>`)
  }

  variants.forEach((variant, index) => {
    const id = variant.id ?? variant.name ?? `v${index}`
    const rawBandwidth = variant.bandwidth ?? variant.videoBitrate ?? 1_000_000
    const bandwidth = Number.isFinite(rawBandwidth) && rawBandwidth > 0 ? rawBandwidth : 1_000_000
    const codec = variant.codecs ?? rfc6381VideoCodec(variant.videoCodec ?? defaultVideoCodec ?? 'h264')
    const repAttrs = [
      `id="${escapeXml(id)}"`,
      `bandwidth="${Math.round(bandwidth)}"`,
      `width="${Math.round(variant.width)}"`,
      `height="${Math.round(variant.height)}"`,
      `codecs="${escapeXml(codec)}"`,
    ]
    if (variant.frameRate && Number.isFinite(variant.frameRate) && variant.frameRate > 0)
      repAttrs.push(`frameRate="${Number(variant.frameRate.toFixed(3))}"`)

    const repUrl = variant.baseUrl ?? options.uri?.(variant, index)

    if (variant.initialization || variant.media) {
      const initAttr = variant.initialization ? ` initialization="${escapeXml(variant.initialization)}"` : ''
      const mediaAttr = variant.media ? ` media="${escapeXml(variant.media)}"` : ''
      lines.push(`      <Representation ${repAttrs.join(' ')}>`)
      lines.push(`        <SegmentTemplate timescale="${timescale}" duration="${scaledSegDur}"${initAttr}${mediaAttr} startNumber="1"/>`)
      lines.push('      </Representation>')
    }
    else if (repUrl) {
      lines.push(`      <Representation ${repAttrs.join(' ')}>`)
      lines.push(`        <BaseURL>${escapeXml(repUrl)}</BaseURL>`)
      lines.push('      </Representation>')
    }
    else {
      lines.push(`      <Representation ${repAttrs.join(' ')}/>`)
    }
  })

  lines.push('    </AdaptationSet>')

  if (hasAudio && defaultAudioCodec) {
    const audioCodecStr = rfc6381AudioCodec(defaultAudioCodec)
    const rawAudioBw = defaultAudioBitrate ?? 128_000
    const audioBw = Number.isFinite(rawAudioBw) && rawAudioBw > 0 ? rawAudioBw : 128_000
    const audioLang = options.audioLanguage ?? 'und'
    lines.push(`    <AdaptationSet id="1" contentType="audio" mimeType="${escapeXml(audioMimeType)}" lang="${escapeXml(audioLang)}" segmentAlignment="true" startWithSAP="1">`)

    if (useTemplates && !options.audioBaseUrl) {
      const initTpl = options.audioInitializationTemplate ?? 'audio/init.mp4'
      const mediaTpl = options.audioMediaTemplate ?? 'audio/seg-$Number$.m4s'
      lines.push(`      <SegmentTemplate timescale="${timescale}" duration="${scaledSegDur}" initialization="${escapeXml(initTpl)}" media="${escapeXml(mediaTpl)}" startNumber="1"/>`)
    }

    if (options.audioBaseUrl) {
      lines.push(`      <Representation id="audio" bandwidth="${Math.round(audioBw)}" codecs="${escapeXml(audioCodecStr)}">`)
      lines.push(`        <BaseURL>${escapeXml(options.audioBaseUrl)}</BaseURL>`)
      lines.push('      </Representation>')
    }
    else {
      lines.push(`      <Representation id="audio" bandwidth="${Math.round(audioBw)}" codecs="${escapeXml(audioCodecStr)}"/>`)
    }

    lines.push('    </AdaptationSet>')
  }

  lines.push('  </Period>')
  lines.push('</MPD>')
  return `${lines.join('\n')}\n`
}

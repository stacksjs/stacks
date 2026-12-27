import type {
  VideoAudioCodecName,
  VideoCapabilities,
  VideoCodecName,
  VideoContentType,
  VideoOutputAction,
  VideoSegment,
} from '../src/index'
import { createProtectedVideoPlaylist, video, videoResponseHeaders } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _Action = Expect<Equal<VideoOutputAction, 'copy' | 'transcode'>>

const _vc: VideoCodecName = 'h264'
const _ac: VideoAudioCodecName = 'aac'
const _ct: VideoContentType = 'application/vnd.apple.mpegurl'
void _vc
void _ac
void _ct

const _caps: VideoCapabilities = {
  videoEncoder: true,
  audioEncoder: true,
  videoCodecs: ['h264', 'vp9'] as const,
  audioCodecs: ['aac', 'opus'] as const,
}

const _builder = video('/clip.mp4')
  .output(['mp4', 'webm'] as const)
  .streaming(['hls'] as const)
  .runtime(_caps)
void _builder

const _headers = videoResponseHeaders(1024, 'abc', 'video/mp4')
void _headers

declare const segs: readonly VideoSegment[]
const _playlist = () => createProtectedVideoPlaylist(segs)
void _playlist

type _All = [_Action]
export type { _All }

import type {
  AudioContainer,
  AudioContentType,
  AudioMimeType,
  AudioOutputAction,
  AudioProfile,
  AudioSegment,
} from '../src/index'
import { audio, audioResponseHeaders, createProtectedAudioPlaylist } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _Container = Expect<Equal<AudioContainer, 'ogg' | 'aac' | 'mp3'>>
type _Mime = Expect<Equal<AudioMimeType, 'audio/ogg; codecs=opus' | 'audio/aac' | 'audio/mpeg'>>
type _Action = Expect<Equal<AudioOutputAction, 'copy' | 'transcode'>>

const _ct: AudioContentType = 'audio/ogg; codecs=opus'
const _profile: AudioProfile = { codec: 'opus', container: 'ogg', duration: 10, sampleRate: 48000, channels: 2 }
void _ct

const _builder = audio('/track.wav')
  .profile(_profile)
  .output(['opus', 'mp3'] as const)
  .runtime({ encoder: true, codecs: ['opus', 'mp3'] as const })
void _builder

const _headers = audioResponseHeaders(2048, 'etag', 'audio/mpeg')
void _headers

declare const segs: readonly AudioSegment[]
const _playlist = () => createProtectedAudioPlaylist(segs)
void _playlist

type _All = [_Container, _Mime, _Action]
export type { _All }

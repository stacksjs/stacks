---
name: stacks-audio
description: Use for native audio derivatives, format processing, waveforms/transcripts, and signed delivery. Covers @stacksjs/audio.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Native audio planning and delivery

audio(source) builds a profile-driven delivery plan. Supply an inspected
AudioProfile and actual runtime encoder/codec capabilities. A declared output
does not prove that an encoder is available.

## Plan versus process

```ts
import {
  assertAudioPlanExecutable,
  audio,
  audioFileResponse,
  inspectAudio,
  signAudioAsset,
  verifyAudioAsset,
} from '@stacksjs/audio'

const plan = audio('podcast.wav')
  .profile({ codec: 'pcm_s16le', container: 'wav', duration: 120, sampleRate: 48000, channels: 2 })
  .content('speech')
  .output(['opus', 'aac'])
  .runtime({ encoder: true, codecs: ['opus', 'aac'] })
  .generate()

assertAudioPlanExecutable(plan)
```

`generate()` returns the plan, including copy/transcode actions and availability.
`assertAudioPlanExecutable` rejects an unavailable encoding path. `process()` or
`processAudioPlan` delegates executable work to the installed native-transcode
implementation. Do not report a generated plan as finished media bytes.

Content type, format and source characteristics determine bitrate/output
selection. `negotiateAudioOutput` handles accept preferences. `createWaveform` and
`normalizeTranscript` build waveform data and transcript/VTT output from supplied
samples/segments; they do not infer spoken text from an audio file themselves.

`audioResponseHeaders` and `audioFileResponse` handle delivery caching and byte-range
responses; `signAudioAsset`/`verifyAudioAsset` and `createProtectedAudioPlaylist`
support protected delivery. Preserve expiration, path and key handling; a protected
playlist still needs an authorized key route.

## Gotchas

- Always pass `.profile(...)` before `.generate()`; omitting inspection throws immediately.
- Loudness targets must fall between `-70` and `0` LUFS (default `-16`).
- `createWaveform` and `normalizeTranscript` format already-extracted samples/segments; they do not run speech-to-text.
- The unit processing tests mock the transcoder, so verify the target host's real codecs before shipping derivatives.
- Source: `core/audio/src/{index,files,inspect,speech-input}.ts`. Evidence: `audio.test.ts` and `process.test.ts`.

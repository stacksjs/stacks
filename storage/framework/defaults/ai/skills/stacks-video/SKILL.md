---
name: stacks-video
description: Use for video renditions, HLS/DASH delivery, preview tracks, signed assets, and range responses. Covers @stacksjs/video.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Native video planning and delivery

video(source) builds a source-profile and runtime-capability-aware plan. Use
inspectVideo where appropriate, then actual encoder/codec capabilities rather
than assuming a host can transcode every output named in a type.

## Plan, process, and serve

deriveVideoLadder and the builder generate rendition/copy/transcode decisions.
assertVideoPlanExecutable rejects unavailable paths. processVideoPlan delegates
work to the installed delivery pipeline and returns actual derivatives/files.
A successful plan alone is not a rendered MP4, WebM, HLS or DASH asset.

createHlsMaster and createPreviewVtt build delivery manifests/tracks.
createProtectedVideoPlaylist, signVideoAsset and verifyVideoAsset support
protected delivery with separately authorized key access. Use videoFileResponse,
parseByteRange and the content/cache header helpers for the file-serving contract;
do not implement a second ad-hoc range parser around the same assets.

Storage, source inspection, source paths, cache behavior and streaming need
verification for the actual deployment target. Processing tests mock the native
pipeline; they do not certify live encoding support on an arbitrary machine.
Test invalid ranges, signatures/expiry, capabilities and file metadata.
Source: core/video/src/index.ts, files.ts and inspect.ts. Retained tests:
video.test.ts, process.test.ts and files.test.ts.

## Uploads: convert on the device, check on the server

```ts
// Browser (import from the browser-only subpath)
import { canPrepareVideoUpload, prepareVideoUpload } from '@stacksjs/video/browser'

const prepared = await prepareVideoUpload(file, { onProgress })
// prepared.video is an upright 720p H.264/AAC faststart MP4 when WebCodecs succeeded,
// or the original file with prepared.converter === null otherwise.

// Server verification (never trust a client "converted" flag)
import { inspectVideoFile, isFaststart, videoFileResponse, webReadyProblems } from '@stacksjs/video'

const info = await inspectVideoFile(savedPath)
const problems = webReadyProblems(info, isFaststart(headBytes))
```

A picked clip is converted in the browser before it is sent, and the server
reads what arrived instead of believing the client.

- Browser: `prepareVideoUpload(file, { onProgress, signal })` from
  `@stacksjs/video/browser` (its own path; nothing server-side comes with it).
  It answers `{ video, poster?, converter }`: an upright H.264 and AAC MP4
  inside 1280 by 720 at 30 frames a second with its index first, and a JPEG
  poster, encoded with the browser's own codecs (WebCodecs through ts-videos).
  It never fails an upload: without WebCodecs, or for a clip the browser cannot
  read, `video` is the original and `converter` is null (`reason` says why).
  Only a cancellation throws. `canPrepareVideoUpload()` is the cheap check.
- Server: `inspectVideo(bytes)` or `inspectVideoFile(path)` (reads the first
  8 MB, the rest only when the index is at the end) answer the container,
  codecs, the frame as shown and its `rotation`; `isFaststart(bytes)` reads the
  box order; `webReadyProblems(inspection, faststart)` lists why a file is not
  what `prepareVideoUpload` makes, and is empty when it is. A client's
  "converted" flag is worth exactly that check.
- Send large files with upload sessions (`createUploadSessions` in
  `@stacksjs/storage`, `uploadInParts` in `@stacksjs/browser`), then inspect
  the finished file by path.

## Gotchas

- There is no server-side encoder in `@stacksjs/video` (Bun has no WebCodecs, and Stacks does not shell out to ffmpeg); convert on the device via `@stacksjs/video/browser`.
- Never import the root `@stacksjs/video` entrypoint in browser bundles; always use `@stacksjs/video/browser`.
- A generated `VideoPlan` is a plan, not finished bytes; call `assertVideoPlanExecutable(plan)` and verify real target runtime codecs.
- Always serve video byte ranges through `videoFileResponse` / `parseByteRange` rather than writing a custom range parser.
- Source: `core/video/src/{index,files,inspect,browser,upload}.ts`. Tests: `video.test.ts`, `process.test.ts`, `files.test.ts`, `upload.test.ts`.

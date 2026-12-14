---
name: stacks-image
description: Use for responsive image variants, format selection, signed transforms, and social cards. Covers @stacksjs/image.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Native image delivery and generation

Use image(source, options) for native responsive variants. This processes image
bytes; it is separate from AI-generated image references or marketing strategy.

## Responsive variants

```ts
import {
  image,
  imageResponseHeaders,
  negotiateImageVariant,
  sanitizeImageUpload,
} from '@stacksjs/image'

// 1. Responsive derivatives
const manifest = await image('public/images/hero.png', { root: process.cwd() })
  .widths([640, 1280])
  .formats(['avif', 'webp', 'jpeg'])
  .generate()
const best = negotiateImageVariant(manifest.variants, request.headers.get('accept') ?? '*/*', 1280)

// 2. Private upload sanitization (strips EXIF, enforces pixel/byte caps)
const clean = await sanitizeImageUpload(rawBytes, {
  maxDimension: 1600,
  format: 'webp',
  quality: 85,
  keepIfSmaller: true,
  thumbnail: { maxDimension: 320, format: 'webp' },
})
```

The builder supports widths, formats, named presets (`avatar`, `content`, `hero`, `thumbnail`),
original inclusion, and storage-adapter publishing. Source roots and `authorize`
constrain source access; never join an untrusted path outside the configured root.

`negotiateImageVariant` respects accepted formats and q-values. Use
`imageResponseHeaders` for delivery and `signImageTransform`/`verifyImageTransform`
for protected transforms.

## Gotchas

- `sanitizeImageUpload` defaults to 12 MiB and 40 million pixels and strips EXIF by re-encoding pixels; never store raw untrusted uploads.
- `keepIfSmaller: true` falls back to the source format re-encoded at quality 90, never the raw un-sanitized upload bytes.
- Signed transform URLs prove request integrity, not model/tenant ownership; enforce authorization separately.
- STX uses native `<img>` tags and the asset pipeline, never a React image wrapper.

## Generated assets

The generate, social, app-store, app-icons, fonts and theme modules provide
native cards, store imagery, icon and screenshot-related assets. Read their
exact exports through the source catalog before choosing an entrypoint.
Use real product copy/assets and keep private data out of public render output.
STX uses img and the asset pipeline, not a framework-specific React image wrapper.

Test no-upscale behavior, requested formats, source authorization, negotiated
responses, signed access and storage publication. Source: core/image/src/index.ts
and its generation modules. Evidence: image.test.ts and generate.test.ts.

## Private uploads

Use `sanitizeImageUpload(bytes, { maxBytes?, maxPixels? })` before storing a private
JPEG, PNG or WebP. It bounds bytes and pixels, applies camera orientation, strips
source metadata by encoding only pixels, and returns canonical bytes/dimensions.
The default caps are 12 MiB and 40 million pixels. Authorization, referencing and
object retention remain application policy.

To compress a photo as it is stored, add `maxDimension` (scale the longest side
down, never up), `format` and `quality` (default: the source's format at 90),
`keepIfSmaller` (return the source's format at 90 when the requested encoding is
not smaller; never the raw upload) and `thumbnail: { maxDimension, format?,
quality? }`, which returns `thumbnail: { bytes, width, height, format }` from the
same decode. Evidence: core/image/tests/upload.test.ts.

---
name: stacks-image
description: Use when generating responsive image variants, selecting image formats, signing transforms, or building native social cards and app imagery. Covers @stacksjs/image and its delivery/generation APIs.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Native image delivery and generation

Use image(source, options) for native responsive variants. This processes image
bytes; it is separate from AI-generated image references or marketing strategy.

## Responsive variants

The builder supports widths, formats, named presets, original inclusion and
generation. Source roots and authorization constrain source access; never join
an untrusted path outside the configured root. Content-addressed variants and
codec-version keys support caching without silently reusing obsolete encodings.
Output can publish through a storage adapter with actual metadata/public URLs.

negotiateImageVariant respects accepted formats and q-values. Use
imageResponseHeaders for delivery and signImageTransform/verifyImageTransform
for protected transforms. Signing access is not the same as model ownership.
Check installed encoders/format support rather than promising every codec works.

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

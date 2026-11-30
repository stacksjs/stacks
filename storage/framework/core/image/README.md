# @stacksjs/image

Native responsive image generation for Stacks, powered by `ts-images`.

## Generate responsive images

```ts
import { image } from '@stacksjs/image'

const manifest = await image('uploads/hero.jpg', {
  root: process.cwd(),
  outputDir: 'public/media/images',
  publicPath: '/media/images',
})
  .preset('hero')
  .formats(['avif', 'webp', 'jpeg'])
  .quality(82)
  .generate()
```

Presets cover `avatar`, `content`, `hero`, and `thumbnail`. Custom transforms can use `.widths()`, `.height()`, `.aspectRatio()`, `.fit()`, and `.position()`. Source-sized output is included where appropriate, and generation never upscales unless `upscale: true` is explicit.

## S3-compatible storage and CloudFront

Pass any structural storage adapter. The adapter can wrap Stacks storage, S3, R2, B2, or another S3-compatible provider.

```ts
const manifest = await image('uploads/avatar.png', {
  authorize: (_path, request) => request.user.can('view-media'),
  authorizationContext: request,
})
  .preset('avatar')
  .storage({
    fileExists: key => disk.exists(key),
    write: async (key, contents) => {
      await disk.put(key, contents)
      return { size: contents.byteLength }
    },
    stat: async key => ({ size: (await disk.stat(key)).size }),
    publicUrl: key => disk.url(key),
  })
  .generate()
```

The returned filenames are content-addressed and safe for an immutable CloudFront behavior. Use a short-lived signed transform for private originals:

```ts
import { signImageTransform, verifyImageTransform } from '@stacksjs/image'

const expires = Math.floor(Date.now() / 1000) + 300
const signature = signImageTransform('/private/hero.jpg?w=1280&format=avif', expires, secret)

if (!verifyImageTransform(requestPath, expires, signature, secret))
  throw new Response('Forbidden', { status: 403 })
```

## STX component and art direction

`<Image>` is supplied by `@stacksjs/components`, automatically loaded by Stacks.

```stx
<Image
  src="{{ fallback.url }}"
  alt="A product on a workbench"
  width="{{ fallback.width }}"
  height="{{ fallback.height }}"
  :sources="[
    { media: '(min-width: 960px)', type: 'image/avif', srcset: desktopAvif },
    { media: '(max-width: 959px)', type: 'image/webp', srcset: mobileWebp },
  ]"
  sizes="(max-width: 959px) 100vw, 50vw"
  priority
/>
```

Use `decorative` instead of empty alt text for decorative images. The component renders responsive, layout-stable HTML without requiring client JavaScript.

The library accepts `srcset` / `srcSet`, `fit` / `objectFit`, `position` / `objectPosition`, and `class` / `className`. `loading` sets the native loading hint; `priority` takes precedence and loads eagerly. `placeholder` supports `blur`, `thumbhash`, `color`, `empty`, `none`, or a CSS background; `placeholderColor` supplies the fallback color.

### Private image uploads

`sanitizeImageUpload(bytes, { maxBytes?, maxPixels? })` accepts JPEG, PNG and WebP,
checks encoded bytes and decoded dimensions before decoding, applies EXIF camera
orientation and encodes only pixels. The returned `{ bytes, format, width, height }`
contains no source EXIF, XMP or comments. Defaults are 12 MiB and 40 million pixels;
the encoded result must fit the byte budget too. Store the returned bytes and use
its dimensions, since orientation can swap width and height. Authorization and
retention remain the application's responsibility.

To compress as well, pass any of:

- `maxDimension`: scale down so the longest side is at most that many pixels. It
  never scales up.
- `format` (`'jpeg'`, `'png'` or `'webp'`) and `quality` (1 to 100): the encoding
  to return. The default is unchanged: the source's format at 90.
- `keepIfSmaller`: when the requested encoding is not smaller than the source's
  format at 90 at the same size, return that instead. Metadata is stripped either
  way; the upload itself is never returned.
- `thumbnail: { maxDimension, format?, quality? }`: also return
  `thumbnail: { bytes, width, height, format }`, cut from the same decoded pixels.
  Format and quality default to the main result's.

```ts
const photo = await sanitizeImageUpload(bytes, {
  maxDimension: 1600,
  format: 'webp',
  quality: 75,
  keepIfSmaller: true,
  thumbnail: { maxDimension: 400, quality: 70 },
})
```

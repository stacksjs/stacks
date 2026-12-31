import type {
  ImageMimeType,
  ImagePosition,
  ImageVerifyFailureReason,
  VerifyImageTransformResult,
} from '../src/index'
import { image, verifyImageTransformDetailed } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _Reason = Expect<Equal<ImageVerifyFailureReason, 'missing' | 'invalid' | 'expired'>>
type _Pos = Expect<Equal<ImagePosition, 'center' | 'top' | 'bottom' | 'left' | 'right' | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'>>

const _mime: ImageMimeType = 'image/webp'
const _customMime: ImageMimeType = 'image/svg+xml'
void _mime
void _customMime

// Discriminated union narrows `reason` to ImageVerifyFailureReason on failure
const _res: VerifyImageTransformResult = verifyImageTransformDetailed('a.png', 100, 'sig', 'sec')

if (!_res.valid) {
  type _NarrowReason = Expect<Equal<typeof _res.reason, ImageVerifyFailureReason>>
  const _check: _NarrowReason = true
  void _check
}

// ImageBuilder accepts readonly widths and formats tuples
const _builder = image('hero.png')
  .widths([320, 640, 1280] as const)
  .formats(['avif', 'webp'] as const)
  .position('top-left')
void _builder

type _All = [_Reason, _Pos]
export type { _All }

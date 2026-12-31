import type {
  BeforeCommentContext,
  BeforeCommentDecision,
  CommentStatus,
  FeedEnclosure,
  FeedEnclosureMimeType,
  FeedItem,
  PageBlock,
  PreviewTokenFailureReason,
  PreviewTokenVerificationResult,
  RedirectSource,
  ValidateBlocksResult,
} from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _CommentStatus = Expect<Equal<CommentStatus, 'pending' | 'approved' | 'rejected' | 'spam'>>
type _BeforeStatus = Expect<Equal<BeforeCommentContext['status'], CommentStatus | undefined>>
type _RedirectSrc = Expect<Equal<RedirectSource, 'manual' | 'slug-change'>>
type _PreviewReason = Expect<Equal<PreviewTokenFailureReason, 'missing-secret' | 'malformed' | 'invalid-signature' | 'expired'>>

// Discriminated PreviewTokenVerificationResult
declare const previewRes: PreviewTokenVerificationResult

if (previewRes.valid) {
  const _id: number = previewRes.payload.id
  const _noReason: undefined = previewRes.reason
  void [_id, _noReason]
}
else {
  const _reason: PreviewTokenFailureReason = previewRes.reason
  const _noPayload: undefined = previewRes.payload
  void [_reason, _noPayload]
}

// Discriminated ValidateBlocksResult and generic PageBlock<TType, TProps>
declare const blocksRes: ValidateBlocksResult

if (blocksRes.ok) {
  const _blocks: PageBlock[] = blocksRes.blocks
  const _noErrs: undefined = blocksRes.errors
  void [_blocks, _noErrs]
}
else {
  const _noBlocks: undefined = blocksRes.blocks
  void _noBlocks
}

const _heroBlock: PageBlock<'hero', { heading: string }> = {
  id: 'b1',
  type: 'hero',
  props: { heading: 'Hello' },
}
const _decision: BeforeCommentDecision = { allowed: true, status: 'approved' }
const _mime: FeedEnclosureMimeType = 'audio/mpeg'
const _enclosure: FeedEnclosure = { url: 'https://example.com/ep1.mp3', length: 1024, type: _mime }
const _item: FeedItem = { title: 'Post', link: 'https://example.com/p', categories: ['news', 'release'] as const, enclosure: _enclosure }
void [_heroBlock, _decision, _item]

type _All = [_CommentStatus, _BeforeStatus, _RedirectSrc, _PreviewReason]
export type { _All }

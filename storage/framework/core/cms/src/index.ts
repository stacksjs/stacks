import * as authors from './authors'
import * as postCategories from './categorizables'
import * as comments from './commentables'
import * as pages from './pages'
import * as posts from './posts'
import * as tags from './taggables'

type PostsModule = typeof posts
type PostCategoriesModule = typeof postCategories
type TagsModule = typeof tags
type CommentsModule = typeof comments
type AuthorsModule = typeof authors
type PagesModule = typeof pages

export interface CmsNamespace {
  posts: PostsModule
  postCategories: PostCategoriesModule
  tags: TagsModule
  comments: CommentsModule
  authors: AuthorsModule
  pages: PagesModule
}

export const cms: CmsNamespace = {
  posts,
  postCategories,
  tags,
  comments,
  authors,
  pages,
}

export default cms

export {
  authors,
  postCategories as categorizable,
  comments,
  pages,
  posts,
  tags,
}

// Real pages: block documents, revisions, redirects, menus, public serving, feeds.
/**
 * Augmentation target: custom CMS block definitions registered by the app.
 * Declared in the package entry so `declare module '@stacksjs/cms'` merges
 * cleanly into `CmsBlockType` and `getBlock()`.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface CmsBlockRegistry {}

export { defaultBlocks, registerDefaultBlocks } from './blocks/defaults'
export { allBlocks, defineBlock, getBlock, parseStoredBlocks, registerBlocks, validateBlocks } from './blocks/registry'
export type { CmsBlockType } from './blocks/registry'
export type { BlockDefinition, BlockError, PageBlock, ValidateBlocksResult } from './blocks/types'
export { buildCommentTree, onBeforeComment } from './commentables/store'
export { VALID_COMMENT_STATUSES } from './commentables/statuses'
export type { CommentStatus } from './commentables/statuses'
export type {
  BeforeCommentContext,
  BeforeCommentDecision,
  BeforeCommentHook,
  CommentHookOptions,
  CommentTreeInput,
  CommentTreeNode,
} from './commentables/store'
export {
  buildCmsAtomFeed,
  buildCmsRssFeed,
  buildCmsSitemap,
  escapeXml,
  generateAtomFeed,
  generateRssFeed,
  generateXmlSitemap,
} from './feeds'
export type {
  AtomFeedOptions,
  BuildCmsFeedOptions,
  BuildCmsSitemapOptions,
  FeedEnclosure,
  FeedEnclosureMimeType,
  FeedItem,
  RssFeedOptions,
  SitemapChangeFreq,
  SitemapEntry,
} from './feeds'
export { renderSafeMarkdown, safeUrl } from './markdown'
export type { SafeMarkdownOptions } from './markdown'
export { fetchMenuTree } from './menus'
export type { MenuTreeItem } from './menus'
export { createPageDocument, fetchPageDocument, PageDocumentError, updatePageDocument } from './pages/document'
export type { EditablePageDocument, SavedPageDocument, SavePageDocumentInput } from './pages/document'
export { cmsNotFoundFallback, cmsPageFallback, isStaticAssetPath, STATIC_ASSET_EXTENSIONS } from './public/fallback'
export { signPreviewToken, verifyPreviewToken } from './public/preview'
export type {
  PreviewEntityType,
  PreviewTokenFailureReason,
  PreviewTokenInput,
  PreviewTokenPayload,
  PreviewTokenVerificationResult,
} from './public/preview'
export { renderCmsPage, resolvePageTemplate, sanitizeTemplateName } from './public/render'
export { normalizePath, resolvePreviewPage, resolvePreviewPost, resolvePublishedPage } from './public/resolve'
export type { PublishedPage, ResolvePublishedPageOptions } from './public/resolve'
export { sanitizeRichText } from './public/sanitize'
export { publishDueContent, publishDuePages, publishDuePosts } from './publish'
export type { PublishDueContentResult } from './publish'
export {
  createRedirect,
  recordRedirectHit,
  recordSlugChangeRedirects,
  resolveRedirect,
  resolveRedirectDetailed,
  VALID_REDIRECT_STATUS_CODES,
} from './redirects'
export type {
  CreateRedirectInput,
  DetailedResolvedRedirect,
  PathMove,
  RedirectSource,
  RedirectStatusCode,
  ResolvedRedirect,
  ResolveRedirectOptions,
} from './redirects'
export {
  diffRevisions,
  fetchPostRevisions,
  fetchRevisions,
  listEntityRevisions,
  listPostRevisions,
  restoreEntityRevision,
  restorePostRevision,
  restoreRevision,
  storeEntityRevision,
  storePostRevision,
  storeRevision,
} from './revisions'
export type {
  FieldDiff,
  LineDiffEntry,
  PageDocumentSnapshot,
  PageRevisionRow,
  PostDocumentSnapshot,
  PostRevisionRow,
  RevisionDiff,
  RevisionEntityType,
  StoreRevisionOptions,
} from './revisions'
export {
  CMS_PREFIXABLE_TABLES,
  CMS_SUBSYSTEMS,
  cmsSubsystem,
  cmsSubsystems,
  cmsTable,
  cmsTablePrefix,
} from './tables'
export type { CmsSubsystem, CmsTableName } from './tables'

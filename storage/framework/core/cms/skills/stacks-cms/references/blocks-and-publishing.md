# CMS Models, APIs, Markdown Blog, Media Embeds, and Config Reference

## Contents
- [Models and database tables](#models-and-database-tables)
- [CMS namespace APIs (posts, authors, tags, comments)](#cms-namespace-apis-posts-authors-tags-comments)
- [The `commentable` trait and CLI moderation](#the-commentable-trait-and-cli-moderation)
- [CMS admin and public blog routes](#cms-admin-and-public-blog-routes)
- [Markdown blog (`content/blog`, `@stacksjs/cms/blog`)](#markdown-blog-contentblog-stacksjscmsblog)
- [Post bodies: images, grids, zoom, and embeds (`@stacksjs/cms/article`)](#post-bodies-images-grids-zoom-and-embeds-stacksjscmsarticle)
- [Configuration (`config/cms.ts`, `config/blog.ts`) and lazy DB init](#configuration-configcmsts-configblogts-and-lazy-db-init)

## Models and database tables

| Model | Table | Key attributes & traits |
|---|---|---|
| `Post` | `posts` | `belongsTo(['Author'])`; traits: UUID, Timestamps, Search, Seeder (20), Categorizable, Taggable, Commentable, API; `title` (3-255), `content` (10-100000), `excerpt` (10-500), `poster`, `views` (0), `publishedAt`, `status` (`published`/`draft`/`archived`), `isFeatured` |
| `Author` | `authors` | `hasMany(['Post'])`, `belongsTo(['User'])`; `name` (5-255), `email` (unique); composite index `(email, name)` |
| `Page` | `pages` | `belongsTo(['Author'])`; `title`, `template` (`default`/`landing`/`blog`/`contact`), `views`, `conversions`, `publishedAt` |
| `Comment` | `comments` | `belongsTo(['Post', 'User'])`; `authorName`, `authorEmail`, `content` (1-2000), `status` (`pending`/`approved`/`spam`/`trash`), `ipAddress`, `userAgent`, `isApproved` |
| `Tag` | `tags` | `name` (unique, 2-50), `slug` (unique), `description`, `postCount`, `color` |

Pivot/taxonomy tables: `taggable_models`, `categorizables`, `categorizable_models`.

## CMS namespace APIs (posts, authors, tags, comments)

`CmsNamespace`: `{ posts: PostsModule, postCategories: PostCategoriesModule, tags: TagsModule, comments: CommentsModule, authors: AuthorsModule, pages: PagesModule }`.

```typescript
// Posts (cms.posts)
fetchById(id) / fetchAll() / fetchByStatus('published' | 'draft' | 'archived')
fetchByCategory(category) / fetchByAuthor(authorId) / fetchByMinViews(minViews) / fetchPublishedAfter(timestamp)
store(data: NewPost & { body?: string, category?: string })
attach(postId, 'categorizable_models' | 'taggable_models', ids)
detach(postId, tableName, ids?) / sync(postId, tableName, ids)
update(id, data: Partial<PostUpdate>) / destroy(id) / bulkDestroy(ids)

// Authors (cms.authors)
findOrCreate(data) / store(data) / findByEmail(email) / findByName(name) / findByUserId(userId)
fetchAll() / fetchById(id) / findByUuid(uuid) / update(id, data) / destroy(id) / destroyMany(ids)

// Tags (cms.tags)
findOrCreateMany(names, taggableType) / firstOrCreate(name, taggableType)
fetchTags() / fetchTagById(id) / countTaggedPosts(taggableType)
findMostUsedTag(taggableType?) / fetchTagsWithPostCounts() / fetchTagDistribution()

// Comments (cms.comments)
createComment(data) / updateComment(id, input) / approveComment(id) / rejectComment(id) / deleteComment(id)
```

## The `commentable` trait and CLI moderation

`traits: { commentable: true }` (singular; `commentables` is inert) adds instance methods:
```typescript
await post.addComment({ body, author_name?, author_email?, user_id?, title? }, { status: 'pending' | 'approved' })
await post.comments() / post.approvedComments() / post.pendingComments() / post.rejectedComments() // oldest first
await post.commentCount()
```
Only those 5 fields are written (never render guest `author_email`). Moderate via CLI: `buddy comments:list [--status] [--type]`, `buddy comments:approve <id>`, `buddy comments:reject <id>`, `buddy comments:delete <id>`.

## CMS admin and public blog routes

- **Admin (`/cms/*`):** `/cms/posts` (`GET` `PostIndexAction`, `POST` `PostStoreAction`), `/cms/posts/{id}` (`GET` `PostShowAction`, `PATCH` `PostUpdateAction`, `DELETE` `PostDestroyAction`), `PATCH /cms/posts/{id}/views` (`PostViewsUpdateAction`), plus CRUD for `/cms/authors/*`, `/cms/categories/*`, `/cms/tags/*`, `/cms/comments/*`, `/cms/pages/*`.
- **Public blog (`/blog/*`):** `GET /blog/posts`, `/blog/posts/{id}`, `/blog/categories`, `/blog/tags`, `/blog/feed.xml` (RSS 2.0, 20 recent), `/blog/sitemap.xml` (priorities: blog home 0.9, posts 0.8, categories 0.6). Root `/sitemap.xml` merges published posts (see `stacks-server`).

## Markdown blog (`content/blog`, `@stacksjs/cms/blog`)

Table-free blog backed by `content/blog/<slug>.md`. Add `resources/views/blog.stx` (index) and `resources/views/blog/[slug].stx` (post); views server handles `/blog/feed.xml`, `/blog/sitemap.xml`, and root `/sitemap.xml` using the same loader.

```ts
import { articleHead } from '@stacksjs/cms/article'
import { bylineOf, createAuthorResolver, formatPostDate, loadPost, loadPosts, renderPostBody } from '@stacksjs/cms/blog'

const posts = loadPosts()                      // published, featured first then newest (no bodies)
const post = loadPost(useRoute().params?.slug) // null for draft/unknown/path-like slug
const html = renderPostBody(post.body)         // or renderPostBody(md, { allowVideos: true })

export const resolveAuthors = createAuthorResolver({
  lookup: async username => ({ name, avatar, bio, url: `/${username}` }),
}) // module-scoped, caches 10 min
const byline = bylineOf(await resolveAuthors(post)) // [{ name, initials, avatar, bio, url, joiner, avatarStyle }]
```

- Frontmatter keys: `title` (required), `date` (`YYYY-MM-DD`, required), `updated` (`YYYY-MM-DD`, sitemap `lastmod`), `draft: true`, `featured: true`, `description`, `author`, `authors: ada, grace` (with flat `author.ada.{name,avatar,bio}` or single `authorUsername`/`authorAvatar`/`authorBio`), `image`/`imageAlt`, YAML block-list `tags`. Every key is on `post.frontmatter`.
- Extra exports: `parseFrontmatter`, `isPublished`, `authorsOf`, `readingMinutes` (`post.minutes`), `formatPostDate`, `joinNames`, `initialsOf`, `sortPosts`, `isPostSlug`, `blogContentDir`, `normalizeTag`, `tagSlug`, `tagsOf`, `collectTagCounts`, `filterPostsByTag`, `adjacentPosts`.

## Post bodies: images, grids, zoom, and embeds (`@stacksjs/cms/article`)

```ts
const { renderPostHtml, articleHead, articleScript } = require('@stacksjs/cms/article')
post.html = renderPostHtml(markdownHtml) // {!! articleHead() !!} in @push('head'), {!! articleScript() !!} in @push('scripts')
```

- Single `![alt](/images/a.jpg "Caption")` paragraph -> captioned figure; consecutive image paragraphs -> proportioned multi-image grids (2 side-by-side, 3 tall-left + 2 right, 4 2x2, 5+ rows of 3 & 2) using dimensions read from `public/`; lazy loading after first image; click-to-zoom on unlinked images; bare YouTube, Vimeo, or `https://hq.training/a/<id>` line -> embed.
- CSS variables: `--me-radius`, `--me-gap`, `--me-block-space`, `--me-caption-color`, `--me-zoom-backdrop`. Helpers: `imageSize(bytes)`, `publicImageResolver(dir)`.

## Configuration (`config/cms.ts`, `config/blog.ts`) and lazy DB init

```typescript
// config/cms.ts
export default {
  enabled: true,
  tablePrefix: 'cms_', // prefixes CMS tables/indexes only (never users/sites/shared trait tables)
  subsystems: { pages: true, posts: false, taxonomy: true, comments: true, feeds: true },
} satisfies CmsConfig
```

```bash
./buddy cms:install --prefix cms_         # rewrites CMS migrations & indexes to cms_*
./buddy cms:install --without posts       # skips CMS posts migrations & Post model
./buddy cms:install --only pages,feeds    # enables only block pages (+ authors) and feeds
```

- If an app model already claims `table: 'posts'` and `./buddy cms:install` runs without `--prefix`, CMS disables `posts` automatically to preserve the app table.
- Importing `@stacksjs/cms` never boots `@stacksjs/database`/`@stacksjs/orm` eagerly; pure utilities (`defineBlock`, `validateBlocks`, `renderSafeMarkdown`, `sanitizeRichText`, `generateRssFeed`, `generateAtomFeed`, `generateXmlSitemap`, `normalizePath`, `cmsTable`, `cmsSubsystem`) work without a DB.
- `config/blog.ts` supports `subdomain`, `title`, `description`, `postsPerPage`, `enableRss`, `enableSitemap`, `social`, `theme` (`enableComments` and `enableSearch` are declared but not yet honored by the static builder).

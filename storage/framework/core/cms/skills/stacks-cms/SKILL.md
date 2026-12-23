---
name: stacks-cms
description: Use for CMS posts, authors, block pages, revisions, menus, redirects, scheduled publishing, and RSS/JSON feeds.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks CMS

Two CMS workflows: validated block document pages ([PAGES.md](PAGES.md)) + legacy database posts/authors/tags/comments (`@stacksjs/cms`), plus a zero-table Markdown blog (`@stacksjs/cms/blog` + `@stacksjs/cms/article`).

## Key Paths

- Core package: `storage/framework/core/cms/src/` (`index.ts`, `blog.ts`, `build.ts`, `posts/`, `authors/`, `pages/`, `categorizables/`, `taggables/`, `commentables/`)
- Default models & actions: `storage/framework/defaults/app/Models/Content/{Post,Author,Page}.ts`, `Comment.ts`, `Tag.ts`, `storage/framework/defaults/app/Actions/Cms/`
- Config & routes: `config/cms.ts`, `config/blog.ts`, `routes/api.ts`

## Choosing the Right Surface

- **Block pages / public CMS fallback:** start with the validated document APIs in [PAGES.md](PAGES.md), not raw `pages` column writes. Scope document pages to an explicit site ID (`stacks-sites`).
- **Simple developer/marketing blog:** store Markdown in `content/blog/<slug>.md` and render via `@stacksjs/cms/blog` (`loadPosts`, `loadPost`, `renderPostBody`, `createAuthorResolver`) + `@stacksjs/cms/article` (`renderPostHtml`, `articleHead`, `articleScript`).
- **Avoiding `posts` table collisions:** install with `./buddy cms:install --prefix cms_`, `--without posts`, or `--only pages,feeds`, or configure `tablePrefix` / `subsystems` in `config/cms.ts`.
- **Pure utilities need no DB:** `defineBlock`, `validateBlocks`, `renderSafeMarkdown`, `sanitizeRichText`, `generateRssFeed`, `generateAtomFeed`, `generateXmlSitemap`, `normalizePath`, `cmsTable`, `cmsSubsystem` never load `@stacksjs/database` at import time.

## When to Read References

- [PAGES.md](PAGES.md) - Validated block document pages, revisions, menus, redirects, and site-scoped CMS fallback.
- [references/blocks-and-publishing.md](references/blocks-and-publishing.md) - `Post`/`Author`/`Page`/`Comment`/`Tag` models, `cms.{posts,authors,tags,comments}` APIs, `commentable` trait + `buddy comments:*`, admin/blog routes, `content/blog` frontmatter/bylines/tags, `@stacksjs/cms/article` grids/zoom/embeds, and `config/cms.ts` / `config/blog.ts`.

## Gotchas

- CMS post categories live in `categorizables`; `Post`'s `belongsToMany(Category)` resolves commerce `categories` (separate ID space, `#2584`) - use the CMS categorization module instead.
- `traits: { commentable: true }` is singular (`commentables` is inert); never render guest `author_email` publicly.
- Polymorphic categories, tags, and comments use `*_type` columns. `Post.content` maps from DB column `body`.
- `PostStoreAction` auto-creates authors (`findOrCreate`) and auto-attaches category/tag pivots (`attach()`); updates use `sync()`. `PATCH /cms/posts/{id}/views` increments atomically.
- RSS feeds cap at 20 recent published posts; `enableComments` and `enableSearch` in `config/blog.ts` are not yet honored by the static builder.
- Comment status starts `pending` and moves to `approved`, rejected (`spam`), or `trash`.

/**
 * The installable feature bundles, and nothing else.
 *
 * Its own module, with no imports at all, so a consumer that only needs the
 * names does not pull `node:fs` and `@stacksjs/path` with them. That consumer
 * is `@stacksjs/config`, which derives its own feature list from this one and
 * is imported on the earliest path in every process - the manifest half of
 * this package costs about a millisecond there, and this costs nothing.
 *
 * A name here is a bundle with a `<feature>:install` command, a file manifest,
 * a table manifest and migration gating. `auth` is deliberately not one: see
 * `@stacksjs/config`'s feature list, which adds it.
 */
export const FEATURE_NAMES = [
  'dashboard',
  'commerce',
  'cms',
  'forms',
  'marketing',
  'monitoring',
  'realtime',
  'queue',
] as const

export type FeatureName = (typeof FEATURE_NAMES)[number]

/**
 * Independent CMS subsystems that can be toggled on or off in `config/cms.ts`
 * (stacksjs/stacks#3710). Setting `posts: false` lets an application adopt CMS
 * block pages, menus, redirects, and taxonomy without colliding with its own
 * `posts` table or `Post` model.
 */
export const CMS_SUBSYSTEMS = [
  'pages',
  'posts',
  'taxonomy',
  'comments',
  'feeds',
] as const

export type CmsSubsystem = (typeof CMS_SUBSYSTEMS)[number]

/**
 * Every CMS-managed database table eligible for `config.cms.tablePrefix`
 * (e.g. `cms_posts`, `cms_pages`, `cms_authors`). Matches `FEATURE_TABLES.cms`
 * plus `post_revisions`. Core tables (`users`, `sites`) and shared ORM trait
 * tables (`taggables`, `categorizables`, `categorizable_models`) are never
 * prefixed.
 */
export const CMS_PREFIXABLE_TABLES = [
  'posts',
  'post_revisions',
  'pages',
  'page_revisions',
  'authors',
  'redirects',
  'menus',
  'menu_items',
  'tags',
  'taggable_models',
  'comments',
  'commentables',
] as const

export type CmsTableName = (typeof CMS_PREFIXABLE_TABLES)[number]

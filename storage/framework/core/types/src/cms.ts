export type CmsSubsystem = 'pages' | 'posts' | 'taxonomy' | 'comments' | 'feeds'

export interface CmsSubsystemsConfig {
  /** Block pages, page revisions, menus, and redirects (`pages`, `page_revisions`, `menus`, `menu_items`, `redirects`). */
  pages?: boolean
  /** CMS editorial posts (`posts`, `post_revisions`). Set `false` when the app owns its own `posts` table. */
  posts?: boolean
  /** CMS tags and categories (`tags`, `taggables`, `taggable_models`, `categorizables`, `categorizable_models`). */
  taxonomy?: boolean
  /** CMS comments (`comments`, `commentables`). */
  comments?: boolean
  /** RSS, Atom, and XML sitemap feeds. */
  feeds?: boolean
}

/**
 * **CMS Options**
 *
 * Top-level feature gate, optional table prefix, and per-subsystem toggles.
 * The CMS bundle stays inert at boot when `enabled` is `false`.
 */
export interface CmsOptions {
  enabled?: boolean
  /** Optional deploy-target gate, e.g. `['production']`. */
  env?: string[]
  /**
   * Optional table prefix prepended to CMS-managed tables (e.g. `'cms_'` ->
   * `cms_posts`, `cms_pages`, `cms_authors`, ...). Defaults to `''`.
   */
  tablePrefix?: string
  /**
   * Per-subsystem toggles. Any omitted subsystem inherits `enabled` (true when
   * CMS is enabled). Shorthand top-level keys (`pages`, `posts`, `taxonomy`,
   * `comments`, `feeds`) are also accepted.
   */
  subsystems?: CmsSubsystemsConfig
  /** Shorthand for `subsystems.pages`. */
  pages?: boolean
  /** Shorthand for `subsystems.posts`. */
  posts?: boolean
  /** Shorthand for `subsystems.taxonomy`. */
  taxonomy?: boolean
  /** Shorthand for `subsystems.comments`. */
  comments?: boolean
  /** Shorthand for `subsystems.feeds`. */
  feeds?: boolean
}

export type CmsConfig = Partial<CmsOptions>

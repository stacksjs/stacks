import type { TableRegistry } from './index'

/**
 * The pivot tables the trait migrations own.
 *
 * Declared here rather than derived because no model declares them: they are
 * created by `migrateTraitTables()` for whichever models opt into the
 * commentable / taggable / categorizable traits. `traitTableNames()` in
 * `@stacksjs/database` is typed against this, so the runtime list and the type
 * cannot drift apart without a compile error.
 */
export type TraitTableName =
  | 'chat_conversations'
  | 'chat_messages'
  | 'commentables'
  | 'taggables'
  | 'categorizables'
  | 'commentable_upvotes'
  | 'taggable_models'
  | 'categorizable_models'
  | 'model_audits'

/**
 * Every table the framework owns that no model declares.
 */
export type FrameworkTableName =
  | TraitTableName
  | 'categories_models'
  | 'passkeys'
  | 'password_resets'
  | 'migrations'

/**
 * A table name, as narrow as the application has made it.
 *
 * Falls back to `string` while the registry is empty, for the same reason
 * {@link ModelNames} does.
 */
export type TableNames =
  | (keyof TableRegistry extends never ? string : keyof TableRegistry & string)
  | FrameworkTableName

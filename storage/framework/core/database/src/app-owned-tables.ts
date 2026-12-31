/**
 * Auth tables an application may take over with a model of its own.
 *
 * `migrateAuthTables` (auth-tables.ts) leaves such a table to the app, and the
 * framework's API keys (@stacksjs/auth) refuse it. The keys ask at request
 * time, so this module stays on the request-time entry (`./runtime`): model
 * files read from source, with no migration tooling, generator or model
 * staging behind it.
 */

import { readFileSync } from 'node:fs'
import { appPath } from '@stacksjs/path/project'
import type { ModelSource } from './model-declarations'
import { collectModels, declaredTableName } from './model-declarations'

/**
 * The app's own models (`app/Models`, recursively) whose table is `table`.
 *
 * Read from source with {@link declaredTableName}, so nothing is imported and
 * nothing is staged. For a table the framework creates itself that an app may
 * take over with a model of its own, such as `api_keys`: the answer says who
 * owns the table, whatever the framework's defaults would have created.
 */
export function appModelsForTable(table: string, options: { userRoot?: string } = {}): ModelSource[] {
  const wanted = table.toLowerCase()
  return collectModels(options.userRoot ?? appPath('Models/'), 'user')
    .filter(model => declaredTableName(model) === wanted)
}

/**
 * Auth tables an application may own instead, each with the columns that mark
 * the framework's shape of it. A table or model is the framework's only when it
 * has every one of them.
 *
 * `api_keys` is a common name for a table an app already has. Before the
 * framework shipped first-party keys (stacksjs/stacks#3555), an app could
 * model its own `api_keys` with its own columns; the framework creating its
 * table, or indexing `key_hash` on the app's, broke that app's migrate with
 * "no such column: key_hash". `key_hash` alone does not tell the two apart:
 * it is the obvious name for an app's own hashed keys too. The polymorphic
 * owner (`owner_type`, `owner_id`), `prefix` and `uuid` are the framework's,
 * and they are the columns its DDL indexes and its key functions read.
 *
 * The rest of {@link AUTH_TABLES} are not here: a model over
 * `oauth_access_tokens` describes the columns it reads, not the table, so it
 * never takes the table away from the auth layer.
 */
export const APP_CLAIMABLE_AUTH_TABLES: Readonly<Record<string, readonly string[]>> = {
  api_keys: ['key_hash', 'owner_type', 'owner_id', 'prefix', 'uuid'],
}

/** An attribute named `column`, in either the snake_case or camelCase spelling a model may use. */
function declaresAttribute(source: string, column: string): boolean {
  const camel = column.replace(/_([a-z0-9])/g, (_, letter: string) => letter.toUpperCase())
  return new RegExp(`(?<![\\w$])['"\`]?(?:${column}|${camel})['"\`]?\\s*:`).test(source)
}

/**
 * A model file that hands on one of the framework's default models without
 * describing columns of its own: `export { default } from
 * '@stacksjs/defaults/app/Models/ApiKey'`, the re-export the generator itself
 * suggests for bringing a framework model into an app that has its own
 * `app/Models`. Its attributes are the framework's, in another file.
 */
function reexportsFrameworkModel(source: string): boolean {
  return /\bfrom\s*['"`](?:@stacksjs\/defaults|[^'"`]*\/defaults)\/app\/Models\/[^'"`]+['"`]/.test(source)
    && !/\battributes\s*:/.test(source)
}

/**
 * The claimable auth tables ({@link APP_CLAIMABLE_AUTH_TABLES}) this app's own
 * models take over, each with the model file that owns it.
 *
 * An app model owns the table when its `table` is the claimable one and it does
 * not declare every one of the framework's marking columns (for `api_keys`,
 * `key_hash`, `owner_type`, `owner_id`, `prefix` and `uuid`). A model that
 * declares them all is the framework's shape, published or
 * extended, and so is one built with `extendModel` or re-exported from the
 * framework's defaults (its attributes are not in its own source): the
 * framework goes on creating and repairing the table, as it did before. Reads
 * model files only, through {@link appModelsForTable}.
 */
export function appOwnedAuthTables(options: { userRoot?: string } = {}): Map<string, string> {
  const owned = new Map<string, string>()

  for (const [table, markers] of Object.entries(APP_CLAIMABLE_AUTH_TABLES)) {
    for (const model of appModelsForTable(table, options)) {
      let source = ''

      try {
        source = readFileSync(model.file, 'utf8')
      }
      catch {
        continue
      }

      if (markers.every(marker => declaresAttribute(source, marker)) || /\bextendModel\s*\(/.test(source) || reexportsFrameworkModel(source))
        continue

      owned.set(table, model.file)
      break
    }
  }

  return owned
}

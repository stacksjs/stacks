/**
 * Model files read from source: where they are and which table each declares.
 *
 * Nothing here imports a model, stages a directory or loads the migration
 * tooling, so the request-time entry (`./runtime`) can carry it: the
 * framework's API keys ask at request time whether an app model owns
 * `api_keys` (`app-owned-tables.ts`), and `model-sources.ts` builds the
 * generator's model set from the same two helpers.
 */

import type { Dirent } from 'node:fs'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

type StringsModule = typeof import('@stacksjs/strings')
let cachedStringsModule: StringsModule | undefined

function loadStringsModule(): StringsModule {
  // eslint-disable-next-line ts/no-require-imports
  return cachedStringsModule ??= require('@stacksjs/strings') as StringsModule
}

export interface ModelSource {
  /** Absolute path to the model file. */
  file: string
  /** Basename without extension, used for collision resolution. */
  name: string
  /** Which root it came from. */
  origin: 'user' | 'framework' | 'package'
  /** For `origin: 'package'`, the package that shipped it. */
  package?: string
}

/** Collect model files recursively, skipping index barrels and dotfiles. */
export function collectModels(root: string, origin: ModelSource['origin'], owner?: string): ModelSource[] {
  if (!existsSync(root))
    return []

  const out: ModelSource[] = []

  const walk = (dir: string) => {
    // `withFileTypes: true` selects the `Dirent[]` overload, which is what the
    // loop below needs for `.name` and `.isDirectory()`. The binding used to
    // be declared as the plain overload's return and cast back twice.
    let entries: Dirent[]

    try {
      entries = readdirSync(dir, { withFileTypes: true })
    }
    catch {
      return
    }

    for (const entry of entries) {
      const full = join(dir, entry.name)

      if (entry.isDirectory()) {
        walk(full)
        continue
      }

      if (!entry.name.endsWith('.ts'))
        continue
      if (entry.name.startsWith('.') || entry.name.startsWith('index'))
        continue

      out.push({ file: full, name: entry.name.replace(/\.ts$/, ''), origin, package: owner })
    }
  }

  walk(root)
  return out
}

/**
 * The table a model file declares, matching how the generator derives it:
 * an explicit `table:` wins, otherwise the pluralised snake_case model name.
 *
 * Read with a regex rather than by importing the model. This runs for every
 * excluded default on every generate, and importing 62 modules (each pulling
 * in `@stacksjs/orm` and `@stacksjs/validation`) to learn a string the file
 * states literally is not worth the boot. A model that computes its table name
 * at runtime is not matched, which costs only the drop suppression below —
 * the table still generates normally.
 */
export function declaredTableName(source: ModelSource): string {
  let contents = ''

  try {
    contents = readFileSync(source.file, 'utf8')
  }
  catch { /* unreadable; fall through to the name-derived default */ }

  const declared = contents.match(/^\s*table:\s*['"`]([^'"`]+)['"`]/m)
  if (declared?.[1])
    return declared[1].toLowerCase()

  const named = contents.match(/^\s*name:\s*['"`]([^'"`]+)['"`]/m)
  const { plural, snakeCase } = loadStringsModule()
  return plural(snakeCase(named?.[1] ?? source.name)).toLowerCase()
}

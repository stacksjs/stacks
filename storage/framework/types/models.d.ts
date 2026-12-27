// The models, and their tables, derived rather than listed.
//
// `ModelNames` and `TableNames` were hand-written unions in `@stacksjs/types`:
// 50 model names against the 97 the application had, and 62 table names with
// two duplicates. A list maintained alongside the thing it lists only ever
// drifts one way, and the drift is silent until somebody writes
// `belongsTo: ['Site']` for a model that plainly exists and is told it does not.
//
// The barrel this reads is generated, but for the RUNTIME:
// `injectGlobalAutoImports` imports it to put the models on `globalThis`. So
// this adds no generation step of its own, and cannot drift from what the
// runtime actually has.

import type { ModelDatabaseTables, ModelRow } from '@stacksjs/orm'

/** Every model, by the name the ORM exposes it under. */
type Models = typeof import('~/storage/framework/auto-imports/models')

/** Configured default database dialect for raw query-builder boolean types. */
type DatabaseCfg = typeof import('~/config/database')['default']
type RawDialect = DatabaseCfg extends { default: 'postgres' } ? 'postgres' : 'sqlite'

/** A model's own `table`, when it declares one as a literal. */
type TableOf<TModel> = TModel extends { table: infer TTable extends string } ? TTable : never

/** Every table the models write to. */
type Tables = { [K in keyof Models]: TableOf<Models[K]> }[keyof Models]

type FactoryModelRows = {
  [K in keyof Models & string]: ModelRow<Models[K]>
}

declare module '@stacksjs/database' {
  interface ModelSchema extends ModelDatabaseTables<Models, RawDialect> {}
}

declare module '@stacksjs/types' {
  interface ModelRegistry extends Record<keyof Models & string, true> {}
  interface TableRegistry extends Record<Tables, true> {}
}

declare module '@stacksjs/testing' {
  interface FactoryModels extends FactoryModelRows {}
}

export {}

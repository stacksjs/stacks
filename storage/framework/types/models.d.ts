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

type SnakeToCamel<S extends string> = S extends `${infer Head}_${infer Tail}`
  ? `${Head}${Capitalize<SnakeToCamel<Tail>>}`
  : S

type SnakeCaseName<S extends string> = S extends `${infer First}${infer Rest}`
  ? First extends Lowercase<First>
    ? `${First}${SnakeCaseName<Rest>}`
    : `_${Lowercase<First>}${SnakeCaseName<Rest>}`
  : S

type ToSnakeCase<S extends string> = SnakeCaseName<S> extends `_${infer Rest}` ? Rest : SnakeCaseName<S>

type HydratedModelRecord<TModel> = TModel extends { readonly find: (id: never) => infer TResult }
  ? NonNullable<Awaited<TResult>>
  : ModelRow<TModel>

type ModelRequestFields<TModel> = TModel extends { readonly find: (id: never) => infer TResult }
  ? NonNullable<Awaited<TResult>> extends { readonly getAttributes: () => infer TRow extends Record<string, unknown> }
    ? TRow & { [K in keyof TRow & string as SnakeToCamel<K> extends keyof TRow ? never : SnakeToCamel<K>]: TRow[K] }
    : ModelRow<TModel>
  : ModelRow<TModel>

type ModelFieldsMap = {
  [K in keyof Models & string]: ModelRequestFields<Models[K]>
}

type BoundModelCamelMap = {
  [K in keyof Models & string as Uncapitalize<K>]: HydratedModelRecord<Models[K]>
}

type BoundModelSnakeMap = {
  [K in keyof Models & string as ToSnakeCase<K> extends Uncapitalize<K> ? never : ToSnakeCase<K>]: HydratedModelRecord<Models[K]>
}

type BoundModelLowerMap = {
  [K in keyof Models & string as Lowercase<K> extends Uncapitalize<K> | ToSnakeCase<K> ? never : Lowercase<K>]: HydratedModelRecord<Models[K]>
}

type BoundModelPascalMap = {
  [K in keyof Models & string]: HydratedModelRecord<Models[K]>
}

type SearchIndexKeyOf<TModel> =
  TModel extends { readonly getDefinition: () => infer TDef }
    ? TDef extends { readonly traits: { readonly useSearch: infer TSearch } }
      ? TSearch extends false | null | undefined
        ? never
        : TSearch extends { readonly index: infer TIdx extends string }
          ? TIdx
          : TableOf<TModel>
      : never
    : never

type SearchableModelIndexMap = {
  [K in keyof Models & string as SearchIndexKeyOf<Models[K]>]: ModelRow<Models[K]>
}

declare module '@stacksjs/database' {
  interface ModelSchema extends ModelDatabaseTables<Models, RawDialect> {}
}

declare module '@stacksjs/types' {
  interface ModelRegistry extends Record<keyof Models & string, true> {}
  interface ModelFieldsRegistry extends ModelFieldsMap {}
  interface BoundModelRegistry extends BoundModelCamelMap, BoundModelSnakeMap, BoundModelLowerMap, BoundModelPascalMap {}
  interface TableRegistry extends Record<Tables, true> {}
  interface SearchIndexRegistry extends SearchableModelIndexMap {}
}

declare module '@stacksjs/testing' {
  interface FactoryModels extends FactoryModelRows {}
}

export {}

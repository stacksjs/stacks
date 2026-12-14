---
name: stacks-model-meta
description: Model metadata and relationship introspector (`@stacksjs/model-meta`) shared by `@stacksjs/orm` and `@stacksjs/database` for table names, relations, pivot tables, and attribute rules.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, Stacks framework (`@stacksjs/model-meta`)
allowed-tools: Read, Glob, Grep, Edit, Write, Bash
---

# Stacks Model Meta

`@stacksjs/model-meta` extracts schema metadata from Stacks `defineModel()` definitions: table names, normalized relationship configs (`hasOne`, `hasMany`, `belongsTo`, `belongsToMany`, `hasOneThrough`, `hasManyThrough`, `morphOne`, `morphMany`, `morphTo`, `morphToMany`, `morphedByMany`), pivot tables, attribute rule declarations, and fillable/guarded/hidden lists.

Both `@stacksjs/orm` and `@stacksjs/database` depend on `@stacksjs/model-meta` so migration generation and runtime ORM loading resolve the exact same table and foreign-key names without circular imports.

Use `stacks-models` to author models and `stacks-orm` to query them.

## Key Exports

| Category | Exports |
|---|---|
| Names & lookup | `getModelName`, `getTableName`, `modelTableName`, `findUserModel`, `findCoreModel` |
| Relationships & pivots | `getRelations`, `hasRelations`, `getRelationType`, `getRelationCount`, `getPivotTableName`, `getPivotTables`, `fetchOtherModelRelations` |
| Attributes & rules | `extractFields`, `mapEntity`, `getFillableAttributes`, `getGuardedAttributes`, `getHiddenAttributes` |
| Date formatting | `formatDate`, `extractDate`, `toTimestamp` |

## Common Usage

```ts
import {
  extractFields,
  findUserModel,
  getFillableAttributes,
  getPivotTables,
  getRelations,
  getTableName,
} from '@stacksjs/model-meta'

const modelPath = findUserModel('Post.ts')
const model = (await import(modelPath)).default

const table = getTableName(model, modelPath)
const relations = await getRelations(model, 'Post')
const pivots = await getPivotTables(model, modelPath)
const fields = await extractFields(model, modelPath)
const fillable = getFillableAttributes(model, [])
```

## Gotchas

- **`belongsTo` stores the column on `modelKey`, not `foreignKey`:** On a `belongsTo` relation, the FK column lives on the declaring table, so `getRelations()` places any custom `foreignKey` on `RelationConfig.modelKey` and blanks `foreignKey`. Multiple `belongsTo` relations to the same model require distinct `foreignKey` declarations to avoid shadowing.
- **Alphabetical pivot table naming:** `getPivotTableName(a, b)` sorts `[a, b]` alphabetically and joins with `_` unless the model specifies an explicit `pivotTable` / `table`.
- **Trait-injected fillable columns:** `getFillableAttributes()` automatically appends `stripe_id` (`billable`), `uuid` (`useUuid`), and `two_factor_secret` + `public_key` (`useAuth.usePasskey`), plus inverse foreign keys from `otherModelRelations`.
- **`extractFields()` reads the source file:** It parses `rule: schema.*` expressions from disk in addition to inspecting runtime attributes; if the model file no longer exists, it falls back gracefully rather than throwing ENOENT.
- **Related skills:** `stacks-models`, `stacks-orm`, `stacks-database`, `stacks-migrations`.

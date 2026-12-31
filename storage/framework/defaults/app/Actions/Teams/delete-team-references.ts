import type { GdprModelDefinition } from '@stacksjs/orm'
import { getLiveFKs } from '@stacksjs/database/fk-audit'
import { db, getDatabaseDialect, sqlHelpers } from '@stacksjs/database/runtime'
import { gdprTableName } from '@stacksjs/orm'
import { loadModelRegistryWithOrigins } from '@stacksjs/orm/model-registry'
import { path } from '@stacksjs/path'

/** Clear live references owned by default models. The caller owns the transaction. */
export async function deleteTeamReferences(teamId: number): Promise<string[]> {
  const { models, origins } = await loadModelRegistryWithOrigins({
    defaultsRoot: path.frameworkPath('defaults/app/Models'),
    userRoot: path.userModelsPath(),
  })
  const policies = new Map<string, 'detach' | 'delete'>()
  const appTables = new Set<string>()

  for (const [name, definition] of Object.entries<GdprModelDefinition>(models)) {
    const table = gdprTableName(name, definition).toLowerCase()
    if (origins[name] === 'app')
      appTables.add(table)
    else
      policies.set(table, definition.traits?.gdpr?.erasure === 'keep' ? 'detach' : 'delete')
  }

  const references = await getLiveFKs()
  const sql = sqlHelpers(getDatabaseDialect())
  const delimiter = sql.isMysql ? '`' : '"'
  const quote = (value: string) => `${delimiter}${value.replaceAll(delimiter, delimiter + delimiter)}${delimiter}`
  const blockers = new Set<string>()

  async function clearChildren(parent: string, parentScope: string, ancestors: ReadonlySet<string>): Promise<void> {
    for (const reference of references) {
      if (reference.toTable.toLowerCase() !== parent.toLowerCase())
        continue

      const name = reference.fromTable.toLowerCase()
      const table = quote(reference.fromTable)
      const column = quote(reference.fromColumn)
      const scope = `${column} IN (SELECT ${quote(reference.toColumn)} FROM ${quote(parent)} WHERE ${parentScope})`
      const policy = appTables.has(name) ? undefined : policies.get(name)

      if (!policy || ancestors.has(name)) {
        const rows = await db.unsafe(`SELECT 1 FROM ${table} WHERE ${scope} LIMIT 1`, [teamId]).execute()
        if (rows.length > 0)
          blockers.add(reference.fromTable)
        continue
      }

      if (policy === 'detach') {
        await db.unsafe(`UPDATE ${table} SET ${column} = NULL WHERE ${scope}`, [teamId]).execute()
        continue
      }

      await clearChildren(reference.fromTable, scope, new Set([...ancestors, name]))
      if (!blockers.size)
        await db.unsafe(`DELETE FROM ${table} WHERE ${scope}`, [teamId]).execute()
    }
  }

  await clearChildren('teams', `${quote('id')} = ${sql.param(1)}`, new Set(['teams']))
  return [...blockers].sort()
}

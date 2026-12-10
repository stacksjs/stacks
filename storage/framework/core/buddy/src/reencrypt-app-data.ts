import process from 'node:process'
import { config, overridesReady } from '@stacksjs/config'
import { db, ensureDatabaseConfigLoaded, mutationCount, tableHasColumn } from '@stacksjs/database/runtime'
import { collectEncryptedAttributes, reencryptAttribute } from '@stacksjs/orm'
import { loadModelRegistry } from '@stacksjs/orm/model-registry'
import { path } from '@stacksjs/path'
import { decrypt, encrypt, getPreviousAppKeys, isSealed, SEALED_PREFIX } from '@stacksjs/security'
import { snakeCase } from '@stacksjs/strings'

type Format = 'attribute' | 'sealed' | 'envelope'

interface Target {
  table: string
  column: string
  primaryKey: string
  format: Format
}

interface ReencryptionCount {
  target: string
  rewritten: number
  remaining: number
}

const PAGE_SIZE = 200
const BUILTIN_TARGETS: Target[] = [
  { table: 'users', column: 'two_factor_secret', primaryKey: 'id', format: 'sealed' },
  { table: 'outbound_webhook_endpoints', column: 'secret', primaryKey: 'id', format: 'envelope' },
  { table: 'outbound_webhook_endpoints', column: 'previous_secret', primaryKey: 'id', format: 'envelope' },
]

async function encryptedTargets(): Promise<Target[]> {
  let unreadable = 0
  const models = await loadModelRegistry({
    defaultsRoot: path.frameworkPath('defaults/app/Models'),
    userRoot: path.userModelsPath(),
    onImportError: () => { unreadable++ },
  })
  if (unreadable)
    throw new Error(`Could not inspect ${unreadable} model definition(s). No data was changed.`)

  const targets = new Map(BUILTIN_TARGETS.map(target => [`${target.table}.${target.column}`, target]))
  for (const definition of Object.values(models)) {
    const table = definition.table
    if (typeof table !== 'string') continue
    const primaryKey = typeof definition.primaryKey === 'string' ? snakeCase(definition.primaryKey) : 'id'
    for (const attribute of collectEncryptedAttributes(definition)) {
      const column = snakeCase(attribute)
      targets.set(`${table}.${column}`, { table, column, primaryKey, format: 'attribute' })
    }
  }
  return [...targets.values()]
}

async function rewriteValue(stored: string, format: Format, primary: string, previous: readonly string[]): Promise<string | undefined> {
  if (format === 'attribute')
    return reencryptAttribute(stored, primary, previous)
  if (format === 'sealed' && !isSealed(stored))
    return

  const envelope = format === 'sealed' ? stored.slice(SEALED_PREFIX.length) : stored
  try {
    await decrypt(envelope, primary)
    return
  }
  catch (error) {
    const [first, ...rest] = previous
    if (!first) throw error
    const plaintext = await decrypt(envelope, { key: first, previousKeys: rest })
    const rewritten = await encrypt(plaintext, primary)
    return format === 'sealed' ? SEALED_PREFIX + rewritten : rewritten
  }
}

export async function reencryptAppData(dryRun: boolean): Promise<ReencryptionCount[]> {
  await overridesReady
  const primary = process.env.APP_KEY || config.app.key
  if (!primary)
    throw new Error('APP_KEY is not configured.')
  const previous = [...new Set(getPreviousAppKeys())].filter(key => key !== primary)
  const targets = await encryptedTargets()
  await ensureDatabaseConfigLoaded()

  const totals: ReencryptionCount[] = []
  for (const { table, column, primaryKey, format } of targets) {
    if (!await tableHasColumn(table, column, db.primary)) continue

    const summary = { target: `${table}.${column}`, rewritten: 0, remaining: 0 }
    totals.push(summary)
    let cursor: unknown
    for (;;) {
      let query = db.primary.selectFrom(table).select([primaryKey, column]).whereNotNull(column)
        .orderBy(primaryKey, 'asc').limit(PAGE_SIZE)
      if (cursor !== undefined)
        query = query.where(primaryKey, '>', cursor)
      const rows = await query.execute() as Array<Record<string, unknown>>
      if (rows.length === 0) break

      for (const row of rows) {
        const stored = row[column]
        if (typeof stored !== 'string' || stored === '') continue
        let rewritten: string | undefined
        try { rewritten = await rewriteValue(stored, format, primary, previous) }
        catch {
          // Ciphertext that none of the keys can authenticate stays untouched.
          summary.remaining++
          continue
        }
        if (rewritten === undefined) continue
        if (dryRun) {
          summary.rewritten++
          summary.remaining++
          continue
        }
        const result = await db.updateTable(table).set({ [column]: rewritten })
          .where(primaryKey, '=', row[primaryKey]).where(column, '=', stored).execute()
        const changed = mutationCount(result)
        summary.rewritten += changed
        if (changed === 0) summary.remaining++
      }
      cursor = rows.at(-1)?.[primaryKey]
      if (cursor === undefined)
        throw new Error(`Could not determine the primary key of ${table}.`)
    }
  }
  return totals
}

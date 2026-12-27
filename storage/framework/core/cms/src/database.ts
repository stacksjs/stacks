type DatabaseRuntime = typeof import('@stacksjs/database/runtime')
export type StacksDatabase = DatabaseRuntime['db']
export type StacksTransaction = Parameters<Parameters<StacksDatabase['transaction']>[0]>[0]
export type CmsDatabaseHandle = Pick<StacksDatabase, 'selectFrom' | 'insertInto' | 'updateTable' | 'deleteFrom'>

let runtimePromise: Promise<DatabaseRuntime> | undefined

/**
 * Lazily load `@stacksjs/database/runtime` on first query/helper call so
 * importing `@stacksjs/cms` never initializes the database layer at module
 * evaluation time (stacksjs/stacks#3710).
 */
export async function getDatabaseRuntime(): Promise<DatabaseRuntime> {
  runtimePromise ??= import('@stacksjs/database/runtime')

  return runtimePromise
}

export async function getDb(): Promise<StacksDatabase> {
  const runtime = await getDatabaseRuntime()

  return runtime.db
}

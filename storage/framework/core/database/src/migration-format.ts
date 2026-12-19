import process from 'node:process'

export async function shouldEmitTypeScriptMigrations(): Promise<boolean> {
  const envFmt = process.env.DB_MIGRATIONS_FORMAT?.trim().toLowerCase()
  if (envFmt === 'ts' || envFmt === 'typescript' || envFmt === 'schema')
    return true
  if (envFmt === 'sql')
    return false

  try {
    const { config, overridesReady } = await import('@stacksjs/config')
    await overridesReady.catch(() => {})
    return (config?.database as { migrationsFormat?: string } | undefined)?.migrationsFormat?.toLowerCase() === 'ts'
  }
  catch {
    return false
  }
}

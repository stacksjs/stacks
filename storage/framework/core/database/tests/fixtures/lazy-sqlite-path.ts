import process from 'node:process'

const [helper, selected, later] = process.argv.slice(2)
if (helper === 'path')
  await import('@stacksjs/path')
else if (helper === 'testing')
  await import('@stacksjs/testing')
else
  throw new Error(`Unknown helper: ${helper}`)

process.env.DB_DATABASE_PATH = selected
const { db } = await import('@stacksjs/database')

async function databaseFile(): Promise<unknown> {
  const rows = await db.unsafe('PRAGMA database_list').execute()
  return rows.find(row => row.name === 'main')?.file
}

const firstFile = await databaseFile()
process.env.DB_DATABASE_PATH = later
const secondFile = await databaseFile()
console.log(JSON.stringify([firstFile, secondFile]))

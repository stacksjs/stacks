import process from 'node:process'
import { revokeApiKey } from '@stacksjs/auth'
import { ensureDatabaseConfigLoaded } from '@stacksjs/database'
import { log } from '@stacksjs/logging'
import { parseRevokeApiKeyArgs } from './api-key-options'

const id = parseRevokeApiKeyArgs(process.argv.slice(2))

await ensureDatabaseConfigLoaded()

if (!(await revokeApiKey(id))) {
  await log.error(`No API key #${id}.`)
  process.exit(1)
}

log.success(`Revoked API key #${id}. Other processes stop accepting it within their cache TTL.`)

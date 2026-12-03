import process from 'node:process'
import { createApiKey } from '@stacksjs/auth'
import { ensureDatabaseConfigLoaded } from '@stacksjs/database'
import { log } from '@stacksjs/logging'
import { parseMakeApiKeyArgs } from './api-key-options'

const options = parseMakeApiKeyArgs(process.argv.slice(2))

await ensureDatabaseConfigLoaded()
const { plaintext, key } = await createApiKey(options)

log.success(`Created ${key.kind} key #${key.id} "${key.name}" for ${key.ownerType}:${key.ownerId}`)
log.info(`Scopes: ${key.scopes.join(', ') || '(none)'}${key.expiresAt ? `; expires ${key.expiresAt.toISOString()}` : ''}`)
// The one time the plaintext exists outside the caller: only its hash is stored.
log.warn('Copy the key now. It is shown once and cannot be recovered:')
process.stdout.write(`${plaintext}\n`)

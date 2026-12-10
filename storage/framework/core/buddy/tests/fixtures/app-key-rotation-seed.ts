import { Database } from 'bun:sqlite'
import { encryptValue } from '@stacksjs/orm'
import { encrypt, seal } from '@stacksjs/security'

const database = new Database(process.env.DB_DATABASE_PATH!, { create: true })
database.run('CREATE TABLE patients (id INTEGER PRIMARY KEY, diagnosis TEXT)')
database.run('CREATE TABLE users (id INTEGER PRIMARY KEY, two_factor_secret TEXT)')
database.run('CREATE TABLE outbound_webhook_endpoints (id TEXT PRIMARY KEY, secret TEXT, previous_secret TEXT)')
database.run('INSERT INTO patients VALUES (1, ?), (2, ?), (3, NULL)', [
  await encryptValue('private diagnosis') as string,
  'legacy plaintext',
])
database.run('INSERT INTO users VALUES (1, ?), (2, ?)', [await seal('old TOTP secret'), 'legacy TOTP'])
database.run('INSERT INTO outbound_webhook_endpoints VALUES (?, ?, ?)', ['endpoint', await encrypt('current webhook secret'), await encrypt('older webhook secret')])
database.close()

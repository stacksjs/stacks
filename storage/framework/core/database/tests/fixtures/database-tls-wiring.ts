/**
 * Runs in its own process (database-tls-wiring.test.ts): the TLS rule of
 * stacksjs/stacks#3616 reaches the connections the framework opens, and a
 * refused setting stops the first query before anything connects.
 *
 * Nothing is contacted. The hosts do not resolve, and every check either
 * reads a setting or runs before a connection would open.
 */
import process from 'node:process'
import { config, overridesReady } from '@stacksjs/config'
import { config as queryBuilderConfig } from '@stacksjs/query-builder'
import { buildConnectionUrl } from '../../src/ensure-database'
import { assertDatabaseTls, assertDatabaseTlsAtBoot, db, initializeDbConfig } from '../../src/utils'

// The app's config (written by the test) has loaded before any case runs, so
// nothing reloads it under them.
await overridesReady

const failures: string[] = []
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok)
    failures.push(`${name}${detail ? `: ${detail}` : ''}`)
}

function refusal(run: () => unknown): string | null {
  try {
    run()
    return null
  }
  catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

const maintenanceTarget = { dialect: 'postgres' as const, driver: 'postgres', database: 'stacks', host: 'db.invalid', port: 1, username: 'stacks', password: 'secret' }

function configure(appEnv: string, ssl: string | undefined, profile: false | 'hipaa', hosts = { primary: 'db.invalid', replica: 'replica.invalid' }): void {
  process.env.APP_ENV = appEnv
  if (ssl === undefined)
    delete process.env.DB_SSL
  else
    process.env.DB_SSL = ssl
  config.compliance.profile = profile
  initializeDbConfig({
    app: { env: appEnv },
    database: {
      default: 'postgres',
      connections: {
        postgres: { name: 'stacks', host: hosts.primary, port: 1, username: 'stacks', password: 'secret', replicas: [{ host: hosts.replica }] },
      },
    },
  } as never)
}

// A profile in production, DB_SSL unset: TLS everywhere, nothing refused.
configure('production', undefined, 'hipaa')
check('the app connection asks for TLS', (queryBuilderConfig.database as { ssl?: boolean }).ssl === true)
check('the maintenance connection asks for TLS', buildConnectionUrl(maintenanceTarget, 'postgres').endsWith('?ssl=true'))
check('nothing is refused', refusal(assertDatabaseTls) === null, String(refusal(assertDatabaseTls)))

// DB_SSL=false under the profile in production: refused at the first query,
// before a connection opens, and the connection would still ask for TLS.
configure('production', 'false', 'hipaa')
const refused = refusal(assertDatabaseTls)
check('DB_SSL=false is refused', refused?.includes('DB_SSL=false') === true, String(refused))
check('the first query is refused with the same reason', refusal(() => db.selectFrom('users').get()) === refused, String(refusal(() => db.selectFrom('users').get())))
check('the refused connection still asks for TLS', (queryBuilderConfig.database as { ssl?: boolean }).ssl === true)

// A replica on another host is held to it as well, with the primary local.
configure('production', 'false', 'hipaa', { primary: '127.0.0.1', replica: 'replica.invalid' })
check('a remote replica is refused too', refusal(assertDatabaseTls)?.includes('replica.invalid') === true, String(refusal(assertDatabaseTls)))

// Controls: no profile, or a developer's machine, is what it was.
configure('production', 'false', false)
check('no profile: DB_SSL=false is honoured', refusal(assertDatabaseTls) === null && (queryBuilderConfig.database as { ssl?: boolean }).ssl !== true)
check('no profile: the maintenance URL has no TLS', !buildConnectionUrl(maintenanceTarget, 'postgres').includes('ssl'))
configure('local', undefined, 'hipaa')
check('local: no TLS is added', (queryBuilderConfig.database as { ssl?: boolean }).ssl !== true && refusal(assertDatabaseTls) === null)
configure('production', 'true', false)
check('DB_SSL=true asks for TLS without a profile', (queryBuilderConfig.database as { ssl?: boolean }).ssl === true)

// What a server runs at boot: the app's own config, loaded, then the check.
// The app's config/database.ts names a server on another host and its
// config/compliance.ts the HIPAA profile.
configure('production', 'false', 'hipaa')
const atBoot = await assertDatabaseTlsAtBoot().then(() => null, (error: Error) => error.message)
check('a server refuses to boot on it', atBoot?.includes('DB_SSL=false') === true, String(atBoot))

if (failures.length) {
  console.error(failures.join('\n'))
  process.exit(1)
}
// eslint-disable-next-line no-console
console.log('database tls wiring OK')
process.exit(0)

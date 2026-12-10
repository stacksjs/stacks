import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { Database } from 'bun:sqlite'

const project = process.cwd()
const file = join(project, 'fixture.sqlite')
assert.equal(process.env.DB_DATABASE_PATH, file)
process.env.APP_KEY = 'sensitive-chart-api-fixture-encryption-key'
await mkdir(join(project, 'app/Models'), { recursive: true })
await mkdir(join(project, 'app/Middleware'), { recursive: true })
await mkdir(join(project, 'config'), { recursive: true })
const auth = new URL('../../../../defaults/app/Middleware/Auth.ts', import.meta.url).pathname
await writeFile(join(project, 'app/Middleware/Auth.ts'), `export { default } from ${JSON.stringify(auth)}\n`)
await writeFile(join(project, 'package.json'), '{"name":"model-read-audit-fixture"}')
await writeFile(join(project, 'config/compliance.ts'), "export default { profile: 'hipaa' }\n")
const definition = new URL('../../../orm/src/define-model.ts', import.meta.url).pathname
await writeFile(join(project, 'app/Models/User.ts'), `import { defineModel } from ${JSON.stringify(definition)}
export default defineModel({ name: 'User', table: 'users', traits: { useTimestamps: false }, attributes: { name: { type: 'string' } } } as const)
`)
for (const [name, table, audit, sensitive] of [
  ['AuditedNote', 'audited_notes', { reads: true }, false],
  ['PlainNote', 'plain_notes', undefined, false],
  ['MedicalNote', 'medical_notes', undefined, true],
  ['DisabledNote', 'disabled_notes', { reads: false }, true],
  ['Folder', 'folders', undefined, false],
] as const) {
  const options = {
    name,
    table,
    audit,
    ownership: false,
    traits: {
      useTimestamps: false,
      useApi: {
        routes: ['index', 'show'],
        ...(name === 'Folder' && { middleware: { read: [] } }),
        ...(name === 'MedicalNote' && { sensitiveFields: ['name'] }),
        ...(name === 'DisabledNote' && { sensitiveFields: ['name'], middleware: { read: [] } }),
      },
    },
    ...(name === 'Folder' && { hasMany: ['AuditedNote'] }),
    attributes: {
      name: { type: 'string', sensitive },
      password: { type: 'string', hidden: true },
    },
  }
  await writeFile(join(project, `app/Models/${name}.ts`), `import { defineModel } from ${JSON.stringify(definition)}\nexport default defineModel(${JSON.stringify(options)} as const)\n`)
}

const { encryptValue } = await import('../../../orm/src/utils/encrypted')
const sql = new Database(file)
for (const table of ['audited_notes', 'plain_notes', 'medical_notes', 'disabled_notes', 'folders']) {
  sql.run(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY, name TEXT, password TEXT, folder_id INTEGER)`)
  const names = ['clinical-detail', 'another-note'] as const
  const values = table === 'medical_notes' || table === 'disabled_notes' ? await Promise.all(names.map(encryptValue)) : names
  const insert = sql.query(`INSERT INTO ${table} VALUES (?, ?, 'credential-canary', ?)`)
  for (const [index, name] of values.entries())
    insert.run(index + 1, String(name), index + 1)
}
sql.run('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)')
sql.run("INSERT INTO users VALUES (1, 'Read Auditor')")

const { config, overridesReady } = await import('@stacksjs/config')
await overridesReady
config.auth.mfa = { required: false }
const { complianceProfile } = await import('@stacksjs/config/compliance')
assert.equal(complianceProfile(), 'hipaa')
const { closeDatabaseConnection, ensureDatabaseConfigLoaded, initializeDbConfig, migrateAuditChains, verifyAuditChain } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: file } }, queryLogging: { enabled: false } } })
const { configureOrm, releaseOrm } = await import('@stacksjs/query-builder')
configureOrm({ database: file })
const { migrateTraitTables } = await import('../../../database/src/trait-tables')
await migrateTraitTables()
await migrateAuditChains()
const { ensureFrameworkAuthTables } = await import('../../../auth/tests/helpers/auth-schema')
await ensureFrameworkAuthTables()
const { createToken } = await import('../../../auth/src/tokens')
const token = await createToken(1, 'model-read-audit', ['*'])
const { route: router } = await import('@stacksjs/router')
const { default: Show } = await import('../../../../defaults/app/Actions/Dashboard/Models/ModelShowAction')
await import('../../../orm/src/routes')
router.get('/api/dashboard/models/{slug}', Show).middleware('auth')

interface AuditRow {
  auditable_type: string
  auditable_id: string
  event: string
  old_values: string | null
  new_values: string
  user_id: number
  ip_address: string
  user_agent: string
  request_id: string
}

const readAudits = sql.query<AuditRow, [string]>('SELECT * FROM model_audits WHERE request_id = ? ORDER BY id')
for (const nativeRoutes of [false, true]) {
  const server = await router.serve({ port: 0, hostname: '127.0.0.1', nativeRoutes })
  const base = `http://127.0.0.1:${server.port}`
  let requestCount = 0
  try {
    const read = async (path: string, status: number, model?: string, operation?: 'index' | 'show', ids?: string[]) => {
      const requestId = `model-read-${nativeRoutes}-${++requestCount}`
      const headers = { 'x-request-id': requestId, 'user-agent': 'ReadAuditFixture/1.0', authorization: `Bearer ${token.plainTextToken}` }
      if (status === 401) delete (headers as Partial<typeof headers>).authorization
      const response = await fetch(`${base}${path}`, { headers })
      assert.equal(response.status, status, `${path}: ${await response.clone().text()}`)
      assert.equal(response.headers.get('x-request-id'), requestId)
      const audits = readAudits.all(requestId)
      assert.equal(audits.length, model ? 1 : 0, path)
      if (model) {
        const [row] = audits
        assert.equal(row.auditable_type, model)
        assert.equal(row.auditable_id, ids?.[0])
        assert.equal(row.event, 'read')
        assert.equal(row.old_values, null)
        assert.deepEqual(JSON.parse(row.new_values), { operation, ids })
        assert.equal(row.user_id, 1)
        assert.equal(row.ip_address, '127.0.0.1')
        assert.equal(row.user_agent, 'ReadAuditFixture/1.0')
        assert.equal(response.headers.get('cache-control'), 'private, no-store')
      }
      return response.json()
    }

    await read('/api/audited_notes/1', 200, 'AuditedNote', 'show', ['1'])
    const apiIndex = await read('/api/audited_notes?fields=name&sort=id&per_page=1', 200, 'AuditedNote', 'index', ['1'])
    assert.deepEqual(apiIndex.data, [{ name: 'clinical-detail' }], 'audit projection preserves the selected response fields')
    await read('/api/audited_notes?sort=id', 200, 'AuditedNote', 'index', ['1', '2'])
    await read('/api/audited_notes?page=99', 200)
    await read('/api/audited_notes/99', 404)
    await read('/api/audited_notes/1', 401)
    await read('/api/plain_notes/1', 200)
    const medical = await read('/api/medical_notes/1', 200, 'MedicalNote', 'show', ['1'])
    assert.equal('name' in medical.data, false)
    const selected = await read('/api/medical_notes/1?fields=name,password', 200, 'MedicalNote', 'show', ['1'])
    assert.equal(selected.data.name, 'clinical-detail')
    assert.equal('password' in selected.data, false)
    const selectedIndex = await read('/api/medical_notes?fields=name&per_page=1', 200, 'MedicalNote', 'index', ['1'])
    assert.deepEqual(selectedIndex.data, [{ name: 'clinical-detail' }])
    const anonymous = await fetch(`${base}/api/disabled_notes/1?fields=name`)
    assert.equal(anonymous.status, 200)
    assert.equal(anonymous.headers.get('cache-control'), 'private, no-store')
    assert.equal('name' in (await anonymous.json()).data, false)
    await read('/api/disabled_notes/1', 200)
    await read('/api/folders/1?include=audited_notes,audited_notes', 200, 'AuditedNote', 'show', ['1'])
    await read('/api/dashboard/models/audited-note?record=2', 200, 'AuditedNote', 'show', ['2'])
    await read('/api/dashboard/models/audited-note?sort=id&dir=asc', 200, 'AuditedNote', 'index', ['1', '2'])
    await read('/api/dashboard/models/plain-note', 200)
    await read('/api/dashboard/models/medical-note', 200, 'MedicalNote', 'index', ['2', '1'])
    await read('/api/dashboard/models/disabled-note', 200)
    config.compliance.profile = false
    try {
      await read('/api/medical_notes/1', 200)
      await read('/api/audited_notes/1', 200, 'AuditedNote', 'show', ['1'])
    }
    finally {
      config.compliance.profile = 'hipaa'
    }
  }
  finally {
    await server.stop(true)
  }
}
assert.equal((await verifyAuditChain('model_audits')).status, 'ok')
sql.run(`CREATE TRIGGER reject_model_read_audit BEFORE INSERT ON model_audits WHEN NEW.event = 'read'
  BEGIN SELECT RAISE(FAIL, 'fixture audit persistence failure'); END`)
const server = await router.serve({ port: 0, hostname: '127.0.0.1' })
try {
  for (const [path, status] of [['/api/audited_notes/1', 500], ['/api/dashboard/models/audited-note', 503]] as const) {
    const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
      headers: { authorization: `Bearer ${token.plainTextToken}` },
    })
    assert.equal(response.status, status)
    assert(!((await response.text()).includes('clinical-detail')))
  }
}
finally {
  await server.stop(true)
}
await closeDatabaseConnection()
releaseOrm()
sql.close()
console.log('model read audits OK')

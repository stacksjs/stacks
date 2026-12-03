import assert from 'node:assert/strict'

assert(process.env.DB_CONNECTION === 'sqlite' || process.env.DB_DATABASE?.startsWith('stacks_factor_backup_'))
const { overridesReady } = await import('@stacksjs/config')
await overridesReady
const { db, initializeDbConfig, ensureDatabaseConfigLoaded, closeDatabaseConnection } = await import('@stacksjs/database/runtime')
await ensureDatabaseConfigLoaded()
const dialect = process.env.DB_CONNECTION!
initializeDbConfig({ app: { env: 'test' }, database: { default: dialect, queryLogging: { enabled: false }, connections: dialect === 'sqlite'
  ? { sqlite: { database: process.env.DB_DATABASE_PATH } }
  : { postgres: { name: process.env.DB_DATABASE, host: process.env.DB_HOST, port: Number(process.env.DB_PORT), username: process.env.DB_USERNAME, password: process.env.DB_PASSWORD } } } })
const { migrateAuthTables } = await import('../../../database/src/auth-tables')
const { generateTwoFactorSecret, generateTwoFactorToken } = await import('../../src/authenticator')
const { stashPendingTwoFactorSecret, enableTwoFactor, disableTwoFactor, getTwoFactorState, verifyTwoFactorLoginCode } = await import('../../src/two-factor')
const { confirmTwoFactorSetup, disableTwoFactorWithCode, generateTwoFactorRecoveryCodes, regenerateTwoFactorRecoveryCodes, verifyTwoFactorRecoveryCode, remainingTwoFactorRecoveryCodes } = await import('../../src/two-factor-recovery-codes')
try {
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, email VARCHAR(255), two_factor_secret VARCHAR(255), two_factor_enabled BOOLEAN NOT NULL DEFAULT FALSE, two_factor_last_used_step BIGINT)').execute()
  const migration = await migrateAuthTables()
  assert.equal(migration.success, true, migration.error)
  await db.insertInto('users').values([1, 2, 3].map(id => ({ id, email: `factor-${id}@example.invalid` }))).execute()
  const secret = generateTwoFactorSecret()
  await stashPendingTwoFactorSecret(1, secret)
  assert.deepEqual(await confirmTwoFactorSetup(1, 'not-a-code'), { enabled: false, reason: 'invalid' })
  assert.equal((await getTwoFactorState(1)).enabled, false)
  const confirmed = await confirmTwoFactorSetup(1, await generateTwoFactorToken(secret))
  assert.equal(confirmed.enabled, true)
  if (!confirmed.enabled) throw new Error('Setup did not complete')
  assert.equal(confirmed.recoveryCodes.length, 10)
  assert.equal(new Set(confirmed.recoveryCodes).size, 10)
  assert.equal(await remainingTwoFactorRecoveryCodes(1), 10)
  const stored = await db.selectFrom('two_factor_recovery_codes').selectAll().execute()
  assert(stored.every(row => /^[a-f0-9]{64}$/.test(String(row.code_hash))))
  assert(stored.every(row => !confirmed.recoveryCodes.some(code => String(row.code_hash).includes(code.replaceAll('-', '')))))
  assert.equal(await verifyTwoFactorRecoveryCode(2, confirmed.recoveryCodes[0]!), false)
  const attempts = await Promise.all([verifyTwoFactorRecoveryCode(1, confirmed.recoveryCodes[0]!), verifyTwoFactorRecoveryCode(1, confirmed.recoveryCodes[0]!)])
  assert.deepEqual(attempts.sort(), [false, true])
  assert.equal(await remainingTwoFactorRecoveryCodes(1), 9)
  const replacement = await generateTwoFactorRecoveryCodes(1)
  assert.equal(await verifyTwoFactorRecoveryCode(1, confirmed.recoveryCodes[1]!), false)
  assert.equal(await verifyTwoFactorRecoveryCode(1, replacement[0]!.toUpperCase()), true)
  await disableTwoFactor(1)
  assert.equal(await verifyTwoFactorRecoveryCode(1, replacement[1]!), false)
  const newSecret = generateTwoFactorSecret()
  assert.equal(await enableTwoFactor(1, newSecret, await generateTwoFactorToken(newSecret)), true)
  assert.equal(await verifyTwoFactorRecoveryCode(1, replacement[1]!), false, 'old factor versions never recover a new factor')
  const proofCodes = await generateTwoFactorRecoveryCodes(1)
  assert.equal(await regenerateTwoFactorRecoveryCodes(1, 'wrong-proof'), null)
  const rotated = await regenerateTwoFactorRecoveryCodes(1, proofCodes[0]!)
  assert(rotated && rotated.length === 10)
  assert.equal(await verifyTwoFactorRecoveryCode(1, proofCodes[1]!), false)
  assert.equal(await disableTwoFactorWithCode(1, 'wrong-proof'), false)
  assert.equal((await getTwoFactorState(1)).enabled, true)
  assert.equal(await disableTwoFactorWithCode(1, rotated[0]!), true)
  assert.equal((await getTwoFactorState(1)).enabled, false)
  assert.equal((await db.selectFrom('two_factor_recovery_codes').select('user_id').where('user_id', '=', 1).execute()).length, 0)
  assert.equal(await enableTwoFactor(1, newSecret, await generateTwoFactorToken(newSecret)), true)
  assert.equal(await verifyTwoFactorRecoveryCode(1, rotated[1]!), false, 'even reusing the same authenticator secret cannot revive a revoked backup code')
  await stashPendingTwoFactorSecret(3, secret)
  await assert.rejects(async () => db.transaction(async () => {
    assert.equal((await confirmTwoFactorSetup(3, await generateTwoFactorToken(secret))).enabled, true)
    throw new Error('synthetic rollback')
  }), /synthetic rollback/)
  assert.equal((await getTwoFactorState(3)).enabled, false)
  assert.equal((await db.selectFrom('two_factor_pending_secrets').select('user_id').where('user_id', '=', 3).execute()).length, 1)
  assert.equal((await db.selectFrom('two_factor_recovery_codes').select('user_id').where('user_id', '=', 3).execute()).length, 0)

  // Secrets are sealed at rest. Plaintext written before that keeps working
  // and is sealed on its next use, or by the migrate guarantee for accounts
  // nobody signs in to (stacksjs/stacks#3598).
  const { isSealed, SEALED_PREFIX } = await import('@stacksjs/security')
  const { sealTwoFactorSecrets } = await import('../../../database/src/two-factor-secrets')
  const rawSecret = async (id: number) => String((await db.selectFrom('users').select('two_factor_secret').where('id', '=', id).executeTakeFirst())?.two_factor_secret ?? '')
  const enabledRaw = await rawSecret(1)
  assert.ok(isSealed(enabledRaw), `an enabled secret is sealed at rest: ${enabledRaw.slice(0, 12)}`)
  assert.ok(!enabledRaw.includes(newSecret))
  assert.ok(enabledRaw.length <= 255, `fits VARCHAR(255): ${enabledRaw.length}`)
  assert.equal((await getTwoFactorState(1)).secret, newSecret)
  const pendingRaw = String((await db.selectFrom('two_factor_pending_secrets').select('secret').where('user_id', '=', 3).executeTakeFirst())?.secret)
  assert.ok(isSealed(pendingRaw) && !pendingRaw.includes(secret), 'a pending setup secret is sealed too')

  const legacy = generateTwoFactorSecret()
  await db.updateTable('users').set({ two_factor_secret: legacy, two_factor_enabled: true, two_factor_last_used_step: null }).where('id', '=', 2).execute()
  assert.equal(await verifyTwoFactorLoginCode(2, await generateTwoFactorToken(legacy)), true, 'a legacy plaintext secret still verifies')
  assert.ok(isSealed(await rawSecret(2)), 'and is sealed by that use')
  assert.equal((await getTwoFactorState(2)).secret, legacy)

  // Accounts nobody signs in to are sealed by migrate's users guarantee.
  await db.updateTable('users').set({ two_factor_secret: legacy }).where('id', '=', 2).execute()
  assert.equal((await migrateAuthTables()).success, true)
  assert.ok(isSealed(await rawSecret(2)), 'migrate seals a plaintext secret')
  assert.equal((await getTwoFactorState(2)).secret, legacy)
  assert.deepEqual(await sealTwoFactorSecrets(), { sealed: 0, remaining: 0 })
  await db.updateTable('users').set({ two_factor_secret: legacy }).where('id', '=', 2).execute()
  assert.deepEqual(await sealTwoFactorSecrets(), { sealed: 1, remaining: 0 })

  // A sealed value that does not open fails loudly. A 2FA account must never
  // read as having no secret.
  await db.updateTable('users').set({ two_factor_secret: `${SEALED_PREFIX}not-a-ciphertext` }).where('id', '=', 2).execute()
  await assert.rejects(getTwoFactorState(2))
  await assert.rejects(verifyTwoFactorLoginCode(2, '123456'))

  process.stdout.write('two-factor backup codes OK\n')
}
finally { await closeDatabaseConnection() }

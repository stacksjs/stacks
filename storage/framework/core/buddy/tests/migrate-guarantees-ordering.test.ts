import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

// stacksjs/stacks#1952 — a model-migration failure must not skip the
// auth/notification/RBAC table guarantees. The sqlite self-heal replays
// poisoned unique-index migrations; real duplicate rows make the replayed
// CREATE UNIQUE INDEX hard-fail, which aborts the qb runner and makes
// runAction(Action.Migrate) return isErr. Pre-fix the command
// process.exit(FatalError)'d before the migrateAuthTables block, so the
// dirtiest legacy databases — the ones with duplicate rows — never
// received #1948's users.email_verified_at ALTER nor the
// oauth/notification/RBAC tables. The migrate command registers CLI
// actions and calls process.exit, so — like
// actions/tests/auth-setup-email-verified-at.test.ts — the ordering is
// pinned with a source-shape check.

describe('buddy migrate guarantee-table ordering (stacksjs/stacks#1952)', () => {
  const migratePath = resolve(__dirname, '../src/commands/migrate.ts')
  const source = readFileSync(migratePath, 'utf-8')

  // Slice the source into per-command sections so each assertion can't
  // accidentally match the other command's body.
  const freshIdx = source.indexOf(`.command('migrate:fresh'`)
  // The command that follows `migrate:fresh`, whatever it is: pinning a
  // specific name here meant the section silently became the rest of the file
  // the day that command was removed.
  const afterFresh = source.indexOf('.command(', freshIdx + 1)
  const migrateSection = source.slice(0, freshIdx)
  const freshSection = source.slice(freshIdx, afterFresh)
  const freshAction = readFileSync(resolve(__dirname, '../../actions/src/migrate/fresh.ts'), 'utf-8')

  it('migrate: runs migrateAuthTables before the isErr FatalError exit', () => {
    const authCall = migrateSection.indexOf('await migrateAuthTables')
    const failureExit = migrateSection.indexOf('While running the migrate command, there was an issue')
    expect(authCall).toBeGreaterThan(-1)
    expect(failureExit).toBeGreaterThan(authCall)
  })

  it('migrate: lets model migrations create notification tables before framework guarantees', () => {
    const modelMigrate = migrateSection.indexOf('await runAction(Action.Migrate, options)')
    const notificationCall = migrateSection.indexOf('await migrateNotificationTables')
    const failureExit = migrateSection.indexOf('While running the migrate command, there was an issue')
    expect(modelMigrate).toBeGreaterThan(-1)
    expect(notificationCall).toBeGreaterThan(modelMigrate)
    expect(failureExit).toBeGreaterThan(notificationCall)
  })

  it('migrate:fresh: runs migrateAuthTables before the isErr FatalError exit', () => {
    const authCall = freshSection.indexOf('await migrateAuthTables')
    const failureExit = freshSection.indexOf('While running the migrate:fresh command, there was an issue')
    expect(authCall).toBeGreaterThan(-1)
    expect(failureExit).toBeGreaterThan(authCall)
  })

  it('migrate:fresh action lets model migrations own notification tables', () => {
    const authCall = freshAction.indexOf('await migrateAuthTables')
    const modelMigrate = freshAction.indexOf('await runDatabaseMigration')
    // The argument-less call is the FULL post-migration guarantee. A scoped
    // bootstrap (`migrateNotificationTables({ tables: ... })`) legitimately
    // runs BEFORE model migrations so the append-only history can replay on
    // an empty database — matching the bare prefix would pin the wrong call.
    const notificationCall = freshAction.indexOf('await migrateNotificationTables()')
    const failureExit = freshAction.indexOf("log.error('runDatabaseMigration failed')")
    expect(authCall).toBeGreaterThan(-1)
    expect(modelMigrate).toBeGreaterThan(authCall)
    expect(notificationCall).toBeGreaterThan(modelMigrate)
    expect(failureExit).toBeGreaterThan(notificationCall)
  })

  it('migrate and migrate:fresh set up the audit hash chains after the tables they chain (stacksjs/stacks#3611)', () => {
    // model_audits comes from the trait tables, auth_privileged_audits from
    // the impersonation tables and security_events from the auth tables: a
    // chain set up before its table exists is skipped until the next migrate.
    for (const section of [migrateSection, freshSection]) {
      const chains = section.indexOf('await migrateAuditChains')
      expect(chains).toBeGreaterThan(section.indexOf('await migrateTraitTables'))
      expect(chains).toBeGreaterThan(section.indexOf('await migrateEnabledImpersonationTables'))
      expect(chains).toBeGreaterThan(section.indexOf('await migrateAuthTables'))
    }
    const freshChains = freshAction.indexOf('await migrateAuditChains')
    expect(freshChains).toBeGreaterThan(freshAction.indexOf('await migrateTraitTables'))
    expect(freshChains).toBeGreaterThan(freshAction.indexOf('await migrateAuthTables'))
    expect(freshAction.indexOf("log.error('runDatabaseMigration failed')")).toBeGreaterThan(freshChains)
  })

  it('migrate: runs migrateTraitTables after model migrations and before the failure exit', () => {
    // commentables/taggables/categorizables have no model, so the model
    // migration batch never creates them — but an app model that legitimately
    // owns one of those names must still win, hence "after".
    const modelMigrate = migrateSection.indexOf('await runAction(Action.Migrate, options)')
    const traitCall = migrateSection.indexOf('await migrateTraitTables')
    const failureExit = migrateSection.indexOf('While running the migrate command, there was an issue')
    expect(traitCall).toBeGreaterThan(modelMigrate)
    expect(failureExit).toBeGreaterThan(traitCall)
  })

  it('migrate:fresh action runs migrateTraitTables after model migrations', () => {
    const modelMigrate = freshAction.indexOf('await runDatabaseMigration')
    const traitCall = freshAction.indexOf('await migrateTraitTables')
    const failureExit = freshAction.indexOf("log.error('runDatabaseMigration failed')")
    expect(traitCall).toBeGreaterThan(modelMigrate)
    expect(failureExit).toBeGreaterThan(traitCall)
  })

  it('both commands still exit FatalError after a failed model migration', () => {
    for (const [section, outroText] of [
      [migrateSection, 'While running the migrate command, there was an issue'],
      [freshSection, 'While running the migrate:fresh command, there was an issue'],
    ] as const) {
      const failureOutro = section.indexOf(outroText)
      const exitIdx = section.indexOf('process.exit(ExitCode.FatalError)', failureOutro)
      expect(failureOutro).toBeGreaterThan(-1)
      expect(exitIdx).toBeGreaterThan(failureOutro)
    }
  })

  it('migrate:fresh replays existing committed migrations by default instead of generating new ones', () => {
    expect(freshSection).toContain("option('--generate'")
    expect(freshSection).not.toContain("option('--no-generate'")
    expect(freshSection).toContain('STACKS_MIGRATE_NO_GENERATE')
    expect(freshAction).toContain("process.env.STACKS_MIGRATE_NO_GENERATE === '1'")
  })
})

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

function source(path: string): string {
  return readFileSync(resolve(path), 'utf8')
}

describe('team management contract', () => {
  test('models memberships and invitations with authenticated generated APIs', () => {
    const member = source('storage/framework/defaults/app/Models/TeamMember.ts')
    const invitation = source('storage/framework/defaults/app/Models/TeamInvitation.ts')

    expect(member).toContain("table: 'team_members'")
    expect(member).toContain("uri: 'team-members'")
    // A team's own members read through the generated API; changes go through
    // the team routes that check the caller's role. Operators keep the writes.
    expect(member).toContain("routes: ['index', 'show']")
    expect(member).toContain("writes: ['store', 'update', 'destroy']")
    expect(member).toContain("middleware: ['auth', 'team']")
    expect(member).toContain("columns: ['team_id', 'user_id']")
    expect(member).toContain('unique: true')

    expect(invitation).toContain("table: 'team_invitations'")
    expect(invitation).toContain("uri: 'team-invitations'")
    expect(invitation).toContain("routes: ['index', 'show']")
    expect(invitation).toContain("writes: ['destroy']")
    expect(invitation).toContain("middleware: ['auth', 'team']")
    expect(invitation).toContain('tokenHash:')
    expect(invitation).toContain('hidden: true')
    expect(invitation).toContain("name: 'team_invitations_pending_key_unique'")
    expect(invitation).toContain('pendingKey:')
  })

  test('ships model-generated migrations for both team tables', () => {
    const memberMigration = source('database/migrations/0000000163-create-team_members-table.sql')
    const invitationMigration = source('database/migrations/0000000162-create-team_invitations-table.sql')
    const countBackfill = source('database/migrations/0000000166-sync-team-member-counts.sql')
    const pendingKeyBackfill = source('database/migrations/1785502251828-backfill-team-invitation-pending-keys.sql')
    const pendingKeyIndex = source('database/migrations/1785502251829-create-team_invitations_pending_key_unique-index-in-team_invitations.sql')

    expect(memberMigration).toContain('CREATE TABLE IF NOT EXISTS "team_members"')
    expect(memberMigration).toContain('REFERENCES "teams"("id")')
    expect(memberMigration).toContain('REFERENCES "users"("id")')
    expect(memberMigration).toContain('UNIQUE INDEX')

    expect(invitationMigration).toContain('CREATE TABLE IF NOT EXISTS "team_invitations"')
    expect(invitationMigration).toContain('"token_hash" TEXT not null')
    expect(invitationMigration).toContain('"delivery_status"')
    expect(invitationMigration).toContain('UNIQUE INDEX')
    expect(countBackfill).toContain('COUNT(*)')
    expect(countBackfill).toContain('"team_members"."status" = \'active\'')
    expect(pendingKeyBackfill).toContain("SET \"pending_key\" = CAST(\"team_id\" AS TEXT) || ':' || LOWER(TRIM(\"email\"))")
    expect(pendingKeyBackfill).toContain('SELECT MAX("id")')
    expect(pendingKeyIndex).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "team_invitations_pending_key_unique"')
  })

  test('connects dashboard management and secure invitation acceptance routes', () => {
    const dashboardRoutes = source('storage/framework/defaults/routes/dashboard-api.ts')
    const appRoutes = source('storage/framework/defaults/routes/dashboard.ts')
    const acceptance = source('storage/framework/defaults/app/Actions/Teams/AcceptInvitationAction.ts')
    const revocation = source('storage/framework/defaults/app/Actions/Dashboard/Teams/TeamInvitationDestroyAction.ts')

    expect(dashboardRoutes).toContain("route.get('/teams/{id}/people', 'Actions/Dashboard/Teams/TeamPeopleIndexAction')")
    expect(dashboardRoutes).toContain("route.post('/teams/{id}/invitations', 'Actions/Dashboard/Teams/TeamInviteAction')")
    expect(dashboardRoutes).toContain("route.post('/teams/{id}/invitations/{invitationId}/resend'")
    expect(dashboardRoutes).toContain("route.patch('/teams/{id}/members/{memberId}'")
    expect(dashboardRoutes).toContain("route.delete('/teams/{id}/members/{memberId}'")

    expect(appRoutes).toContain("route.get('/api/team-invitation-links/{token}', 'Actions/Teams/ShowInvitationAction')")
    expect(appRoutes).toContain("route.post('/api/team-invitations/{token}/accept', 'Actions/Teams/AcceptInvitationAction').middleware('auth')")
    expect(appRoutes).toContain("route.post('/api/teams', 'Actions/Teams/CreateTeamAction').middleware('auth')")
    expect(acceptance).toContain('db.transaction')
    expect(acceptance).toContain("where('status', '=', 'pending')")
    expect(acceptance).toContain('token_hash: hashInvitationToken(generateInvitationToken())')
    expect(revocation).toContain('token_hash: hashInvitationToken(generateInvitationToken())')
  })

  test('keeps invitation creation, acceptance, and membership counts atomic', () => {
    const invite = source('storage/framework/defaults/app/Actions/Dashboard/Teams/TeamInviteAction.ts')
    const acceptance = source('storage/framework/defaults/app/Actions/Teams/AcceptInvitationAction.ts')
    const memberUpdate = source('storage/framework/defaults/app/Actions/Dashboard/Teams/TeamMemberUpdateAction.ts')
    const memberDestroy = source('storage/framework/defaults/app/Actions/Dashboard/Teams/TeamMemberDestroyAction.ts')
    const memberCount = source('storage/framework/defaults/app/Actions/Dashboard/Teams/team-member-count.ts')

    expect(invite).toContain('await db.transaction(async (rawTrx) => {')
    expect(invite).toContain("where('token_hash', '=', tokenHash)")
    expect(invite).toContain('pending_key: pendingKey')
    expect(invite).toContain('isUniqueViolation(error)')
    expect(invite).toContain("where('token_hash', '=', String(pending.token_hash))")
    expect(invite).toContain('changedRows(expired) !== 1')
    expect(acceptance).toContain('await db.transaction(async (rawTrx) => {')
    expect(acceptance).toContain("where('token_hash', '=', tokenHash)")
    expect(acceptance).toContain("where('status', '=', 'pending')")
    expect(acceptance).toContain('pending_key: null')
    expect(acceptance).toContain('await syncTeamMemberCount(teamId, trx)')
    expect(memberUpdate).toContain('await db.transaction(async (rawTrx) => {')
    expect(memberUpdate).toContain('await syncTeamMemberCount(teamId, trx)')
    expect(memberUpdate).toContain("where('role', '!=', 'owner')")
    // The member is locked before the checks, and the UPDATE's affected-row
    // count is deliberately not read: MySQL reports rows CHANGED, so an
    // idempotent save counted 0 and was refused as a conflict (#2639). The
    // lock is what makes dropping the count safe; team-state-writes.test.ts
    // shows a concurrent ownership transfer is otherwise reported as success.
    expect(memberUpdate).toContain('lookup = lookup.lockForUpdate()')
    expect(memberUpdate).toContain('if (!sqlHelpers(getDatabaseDialect()).isSqlite)')
    expect(memberUpdate).not.toContain('changedRows(')
    expect(memberDestroy).toContain('await db.transaction(async (rawTrx) => {')
    expect(memberDestroy).toContain('await syncTeamMemberCount(teamId, trx)')
    expect(memberDestroy).toContain("where('role', '!=', 'owner')")
    expect(memberDestroy).toContain('changedRows(deleted) !== 1')
    expect(memberDestroy).toContain("throw new TeamStateConflictError('The team member changed before they could be removed.')")
    expect(memberCount).toContain('Number.isSafeInteger(count)')
    expect(memberCount).toContain('sql`count(*) as count`')
    expect(source('storage/framework/defaults/app/Actions/Dashboard/Teams/team-records.ts')).toContain('record.numDeletedRows')
  })

  test('makes invitation delivery and revocation race safe without persisting provider errors', () => {
    const delivery = source('storage/framework/defaults/app/Actions/Dashboard/Teams/team-invitation-delivery.ts')
    const resend = source('storage/framework/defaults/app/Actions/Dashboard/Teams/TeamInvitationResendAction.ts')
    const revocation = source('storage/framework/defaults/app/Actions/Dashboard/Teams/TeamInvitationDestroyAction.ts')
    const people = source('storage/framework/defaults/app/Actions/Dashboard/Teams/TeamPeopleIndexAction.ts')
    const publicInvitation = source('storage/framework/defaults/app/Actions/Teams/ShowInvitationAction.ts')
    const invitationMail = source('storage/framework/defaults/app/Mail/TeamInvitation.ts')

    expect(delivery).toContain("where('token_hash', '=', input.tokenHash)")
    expect(delivery).toContain("recordDeliveryFailure(input, 'APP_URL is not configured.')")
    expect(delivery).toContain("teamOperationalIssue(error, 'Email delivery failed.'")
    expect(delivery).not.toContain('error instanceof Error ? error.message')
    expect(resend).toContain("team_invitations.token_hash as token_hash")
    expect(resend).toContain("where('token_hash', '=', String(invitation.token_hash))")
    expect(resend).toContain('changedRows(result) !== 1')
    expect(resend).toContain('isUniqueViolation(error)')
    expect(revocation).toContain("where('status', '=', 'pending')")
    expect(revocation).toContain("where('token_hash', '=', String(invitation.token_hash))")
    expect(revocation).toContain('changedRows(result) !== 1')
    expect(revocation).toContain('pending_key: null')
    expect(people).toContain('await Promise.all([')
    expect(people).toContain('teamOperationalError(error')
    expect(publicInvitation).toContain('teamOperationalError(error')
    expect(invitationMail).toContain('mail.sendOrFail({')
  })

  test('renders team management through a reusable STX component and canonical buttons', () => {
    const view = source('storage/framework/defaults/views/dashboard/teams/[id].stx')
    const invitationView = source('storage/framework/defaults/views/dashboard/team-invitations/[token].stx')
    const acceptance = source('storage/framework/defaults/resources/components/Dashboard/Teams/TeamInvitationDashboard.stx')
    const apiClient = source('storage/framework/defaults/functions/dashboard-api.ts')
    const component = source('storage/framework/defaults/resources/components/Dashboard/Teams/TeamPeopleDashboard.stx')

    expect(view).toContain('<TeamPeopleDashboard />')
    expect(invitationView).toContain('<TeamInvitationDashboard />')
    expect(invitationView).not.toContain('<script')
    expect(component).toContain('<Button')
    expect(component).toContain('variant="primary"')
    expect(component).toContain('Send invitation')
    expect(component).toContain('<ConfirmDialog')
    expect(component).not.toMatch(/<button\b/)
    expect(component).not.toContain('document.')
    expect(component).not.toContain('window.')
    expect(acceptance).toContain('Accept invitation')
    expect(acceptance).toContain('variant="primary"')
    expect(acceptance).toContain('auth: false')
    expect(apiClient).toContain('options.auth !== false')
  })
})

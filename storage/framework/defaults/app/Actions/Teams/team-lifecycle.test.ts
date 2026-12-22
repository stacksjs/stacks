import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

/**
 * stacksjs/stacks#3590: configurable team roles, ownership transfer behind a
 * password or passkey confirmation, leaving a team, and a seat limit that counts pending
 * invitations. Against a real SQLite database.
 */

const DB_PATH = join(tmpdir(), `stacks-team-lifecycle-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'test'

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig, migrateAuthTables } = await import('@stacksjs/database')
const { config } = await import('@stacksjs/config')
const { makeHash } = await import('@stacksjs/security')
const { assertTeamSeatAvailable, isTeamRole, selectActiveTeam, teamRoles, teamSeatUsage, TeamSeatLimitError } = await import('@stacksjs/auth')
const { normalizeInvitationRole } = await import('../Dashboard/Teams/team-records')
const { default: TransferTeamOwnershipAction } = await import('./TransferTeamOwnershipAction')
const { default: LeaveTeamAction } = await import('./LeaveTeamAction')
const { default: TeamInviteAction } = await import('../Dashboard/Teams/TeamInviteAction')
const { default: InviteTeamMemberAction } = await import('./InviteTeamMemberAction')
const { default: UpdateTeamMemberAction } = await import('./UpdateTeamMemberAction')
const { default: RemoveTeamMemberAction } = await import('./RemoveTeamMemberAction')
const { default: RevokeTeamInvitationAction } = await import('./RevokeTeamInvitationAction')
const { default: ResendTeamInvitationAction } = await import('./ResendTeamInvitationAction')
const { default: TeamPeopleAction } = await import('./TeamPeopleAction')
const { teamManagerRoles } = await import('@stacksjs/auth/team-roles')

const { createPersonalTeam } = await import('../../../../core/auth/src/personal-team')

const TEAM = 1
const OWNER = 1
const DEV = 2
const VIEWER = 3

const auth = config.auth as Record<string, any>
const teamsBefore = auth.teams
let seats: number | null = null

function request(userId: number | undefined, teamId: number, body: Record<string, unknown> = {}): any {
  return {
    _authenticatedUser: userId ? { id: userId } : undefined,
    getParam: (name: string) => (name === 'id' ? String(teamId) : undefined),
    all: () => body,
    user: async () => (userId ? { id: userId } : undefined),
    cookies: { get: () => null },
    headers: new Headers(),
    url: 'http://localhost/',
  }
}

async function roles(): Promise<Record<number, string>> {
  const rows = await db.unsafe(`SELECT user_id, role FROM team_members WHERE team_id = ${TEAM}`).execute() as unknown as Array<{ user_id: number, role: string }>
  return Object.fromEntries(rows.map(row => [row.user_id, row.role]))
}

beforeAll(async () => {
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(`${DB_PATH}${suffix}`))
      unlinkSync(`${DB_PATH}${suffix}`)
  }
  const release = await acquireDbConfigLock()
  try {
    await ensureDatabaseConfigLoaded()
    initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: DB_PATH, prefix: '' } } } })
  }
  finally {
    release()
  }
  auth.teams = { roles: ['owner', 'admin', 'developer', 'billing', 'viewer'], seatLimit: () => seats }
  const hash = await makeHash('correct horse battery', { algorithm: 'bcrypt' })
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT, password TEXT)').execute()
  await db.unsafe(`INSERT INTO users (id, email, password) VALUES (${OWNER}, 'owner@example.com', '${hash}'), (${DEV}, 'dev@example.com', '${hash}'), (${VIEWER}, 'viewer@example.com', '${hash}')`).execute()
  // The runtime-owned auth tables (passkey ceremonies among them), as `buddy migrate` creates them.
  const migrated = await migrateAuthTables()
  if (!migrated.success)
    throw new Error(`auth tables failed to migrate: ${migrated.error}`)
  await db.unsafe('CREATE TABLE teams (id INTEGER PRIMARY KEY, uuid TEXT, name TEXT, member_count INTEGER, status TEXT, created_at TEXT, updated_at TEXT)').execute()
  await db.unsafe(`INSERT INTO teams (id, name, member_count) VALUES (${TEAM}, 'Maps', 3)`).execute()
  await db.unsafe('CREATE TABLE team_members (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, team_id INTEGER, user_id INTEGER, role TEXT, status TEXT, created_at TEXT, updated_at TEXT)').execute()
  await db.unsafe('CREATE TABLE team_invitations (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, team_id INTEGER, email TEXT, role TEXT, token_hash TEXT, pending_key TEXT, invited_by_user_id INTEGER, status TEXT, delivery_status TEXT, delivery_error TEXT, delivered_at TEXT, expires_at TEXT, created_at TEXT, updated_at TEXT)').execute()
  // The Activity model's table, where each change to the team's people is filed.
  await db.unsafe('CREATE TABLE activities (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, description TEXT, subject_type TEXT, subject_id INTEGER, properties TEXT, causer TEXT, user_id INTEGER, ip_address TEXT, team_id INTEGER, request_id TEXT, changes TEXT, created_at TEXT, updated_at TEXT)').execute()
})

/** The team's feed rows written since `after`, oldest first. */
async function feed(after = 0): Promise<Array<{ id: number, type: string, team_id: number, properties: string | null, changes: string | null }>> {
  return await db.unsafe(`SELECT id, type, team_id, properties, changes FROM activities WHERE team_id = ${TEAM} AND id > ${after} ORDER BY id`).execute() as unknown as Array<{ id: number, type: string, team_id: number, properties: string | null, changes: string | null }>
}
const lastFeedId = async () => ((await db.unsafe('SELECT MAX(id) AS id FROM activities').execute() as unknown as Array<{ id: number | null }>)[0]?.id ?? 0)

beforeEach(async () => {
  seats = null
  await db.unsafe('DELETE FROM team_members').execute()
  await db.unsafe('DELETE FROM team_invitations').execute()
  await db.unsafe(`INSERT INTO team_members (team_id, user_id, role, status) VALUES (${TEAM}, ${OWNER}, 'owner', 'active'), (${TEAM}, ${DEV}, 'developer', 'active'), (${TEAM}, ${VIEWER}, 'viewer', 'active')`).execute()
})

afterAll(() => {
  auth.teams = teamsBefore
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      if (existsSync(`${DB_PATH}${suffix}`))
        unlinkSync(`${DB_PATH}${suffix}`)
    }
    catch {
      // best effort
    }
  }
})

test('personal team creation rolls back if the owner membership is skipped', async () => {
  await db.unsafe('CREATE TRIGGER skip_membership BEFORE INSERT ON team_members BEGIN SELECT RAISE(IGNORE); END').execute()
  try {
    await expect(db.transaction(async trx => createPersonalTeam(trx as unknown as typeof db, DEV, 'Dev', 'dev@example.com'))).rejects.toThrow('owner')
    expect(await db.unsafe('SELECT name FROM teams').execute()).toEqual([{ name: 'Maps' }])
  }
  finally {
    await db.unsafe('DROP TRIGGER skip_membership').execute()
  }
})

describe('configured roles', () => {
  test('an app declares five roles without touching framework files', () => {
    expect(teamRoles()).toEqual(['owner', 'admin', 'developer', 'billing', 'viewer'])
    expect(isTeamRole('developer')).toBe(true)
    expect(isTeamRole('member')).toBe(false)
    // Invitations and role changes may grant any of them but owner.
    expect(normalizeInvitationRole('Billing')).toBe('billing')
    expect(normalizeInvitationRole('owner')).toBeNull()
  })

  test('their order is the priority the current team is chosen by', () => {
    const picked = selectActiveTeam({ memberships: [{ team_id: 5, role: 'viewer' }, { team_id: 6, role: 'developer' }] })
    expect(picked).toEqual({ teamId: 6, role: 'developer' })
  })
})

describe('TransferTeamOwnershipAction', () => {
  test('a passkey assertion that does not verify is refused, never falling back to a password', async () => {
    const passkeysBefore = auth.passkeys
    try {
      auth.passkeys = undefined
      const disabled = await TransferTeamOwnershipAction.handle(request(OWNER, TEAM, { user_id: DEV, ceremony: 'x'.repeat(43), credential: {}, password: 'correct horse battery' })) as Response
      expect(disabled.status).toBe(403)
      auth.passkeys = { enabled: true, origin: 'https://app.example' }
      const forged = await TransferTeamOwnershipAction.handle(request(OWNER, TEAM, { user_id: DEV, ceremony: 'x'.repeat(43), credential: { id: 'nope', rawId: 'nope', type: 'public-key', response: {} }, password: 'correct horse battery' })) as Response
      expect(forged.status).toBe(403)
      const missing = await TransferTeamOwnershipAction.handle(request(OWNER, TEAM, { user_id: DEV, ceremony: 'x'.repeat(43) })) as Response
      expect(missing.status).toBe(403)
      expect(await roles()).toMatchObject({ [OWNER]: 'owner', [DEV]: 'developer' })
    }
    finally {
      auth.passkeys = passkeysBefore
    }
  })

  test('refuses without the owner\'s password, and with a wrong one', async () => {
    const without = await TransferTeamOwnershipAction.handle(request(OWNER, TEAM, { user_id: DEV })) as Response
    expect(without.status).toBe(403)
    const wrong = await TransferTeamOwnershipAction.handle(request(OWNER, TEAM, { user_id: DEV, password: 'nope' })) as Response
    expect(wrong.status).toBe(403)
    expect(await roles()).toMatchObject({ [OWNER]: 'owner', [DEV]: 'developer' })
  })

  test('refuses anyone but the owner', async () => {
    const res = await TransferTeamOwnershipAction.handle(request(DEV, TEAM, { user_id: VIEWER, password: 'correct horse battery' })) as Response
    expect(res.status).toBe(403)
  })

  test('refuses a target who is not an active member', async () => {
    const res = await TransferTeamOwnershipAction.handle(request(OWNER, TEAM, { user_id: 99, password: 'correct horse battery' })) as Response
    expect(res.status).toBe(422)
  })

  test('transfers without inventing an admin role in custom role sets', async () => {
    const rolesBefore = auth.teams.roles
    try {
      auth.teams.roles = ['owner', 'developer', 'viewer']
      const result = await TransferTeamOwnershipAction.handle(request(OWNER, TEAM, { user_id: DEV, password: 'correct horse battery' }))
      expect(result).toMatchObject({ transferred: true, previousOwnerRole: 'developer' })
      expect(await roles()).toEqual({ [OWNER]: 'developer', [DEV]: 'owner', [VIEWER]: 'viewer' })
    }
    finally {
      auth.teams.roles = rolesBefore
    }
  })

  test('transferring to an existing co-owner leaves both owners in place', async () => {
    await db.unsafe(`UPDATE team_members SET role = 'owner' WHERE user_id = ${DEV}`).execute()
    const result = await TransferTeamOwnershipAction.handle(request(OWNER, TEAM, { user_id: DEV, password: 'correct horse battery' })) as Response
    expect(result.status).toBe(409)
    expect(await roles()).toMatchObject({ [OWNER]: 'owner', [DEV]: 'owner' })
  })

  test('hands the team over and leaves exactly one owner, the old one an admin', async () => {
    const result = await TransferTeamOwnershipAction.handle(request(OWNER, TEAM, { user_id: DEV, password: 'correct horse battery' }))
    expect(result).toMatchObject({ transferred: true, ownerId: DEV })
    const after = await roles()
    expect(after).toEqual({ [OWNER]: 'admin', [DEV]: 'owner', [VIEWER]: 'viewer' })
    expect(Object.values(after).filter(role => role === 'owner')).toHaveLength(1)
  })
})

describe('LeaveTeamAction', () => {
  test('the last owner cannot leave', async () => {
    const res = await LeaveTeamAction.handle(request(OWNER, TEAM)) as Response
    expect(res.status).toBe(409)
    expect((await roles())[OWNER]).toBe('owner')
  })

  test('a member leaves, and the member count follows', async () => {
    const res = await LeaveTeamAction.handle(request(VIEWER, TEAM)) as Response
    expect(res.status).toBe(200)
    expect(await roles()).not.toHaveProperty(String(VIEWER))
    const [team] = await db.unsafe(`SELECT member_count FROM teams WHERE id = ${TEAM}`).execute() as unknown as Array<{ member_count: number }>
    expect(team?.member_count).toBe(2)
  })

  test('an owner may leave while another owner remains', async () => {
    await db.unsafe(`UPDATE team_members SET role = 'owner' WHERE user_id = ${DEV}`).execute()
    const res = await LeaveTeamAction.handle(request(OWNER, TEAM)) as Response
    expect(res.status).toBe(200)
  })
})

describe('the seat limit', () => {
  test('pending invitations without usable expiry dates cannot reserve seats', async () => {
    seats = 4
    await db.unsafe(`INSERT INTO team_invitations (team_id, status, expires_at) VALUES (${TEAM}, 'pending', NULL), (${TEAM}, 'pending', 'unknown')`).execute()
    await expect(assertTeamSeatAvailable(TEAM)).resolves.toEqual({ members: 3, pending: 0, used: 3, limit: 4 })
  })

  test('counts active members and pending, unexpired invitations', async () => {
    seats = 5
    await db.unsafe(`INSERT INTO team_invitations (team_id, email, role, status, expires_at) VALUES (${TEAM}, 'a@example.com', 'viewer', 'pending', '2999-01-01 00:00:00'), (${TEAM}, 'b@example.com', 'viewer', 'pending', '2000-01-01 00:00:00'), (${TEAM}, 'c@example.com', 'viewer', 'accepted', '2999-01-01 00:00:00')`).execute()
    expect(await teamSeatUsage(TEAM)).toEqual({ members: 3, pending: 1, used: 4, limit: 5 })
  })

  test('refuses an invitation over the limit, counting pending invitations', async () => {
    seats = 4
    await db.unsafe(`INSERT INTO team_invitations (team_id, email, role, status, expires_at) VALUES (${TEAM}, 'a@example.com', 'viewer', 'pending', '2999-01-01 00:00:00')`).execute()
    const res = await TeamInviteAction.handle(request(OWNER, TEAM, { email: 'new@example.com', role: 'developer' })) as Response
    expect(res.status).toBe(402)
    expect((await res.json() as { message: string }).message).toContain('4 of 4')
    const [count] = await db.unsafe(`SELECT count(*) AS c FROM team_invitations WHERE email = 'new@example.com'`).execute() as unknown as Array<{ c: number }>
    expect(count?.c).toBe(0)
  })

  test('lets an accepted invitation take over its own seat', async () => {
    seats = 4
    await db.unsafe(`INSERT INTO team_invitations (team_id, email, role, status, expires_at) VALUES (${TEAM}, 'a@example.com', 'viewer', 'pending', '2999-01-01 00:00:00')`).execute()
    const [invitation] = await db.unsafe('SELECT id FROM team_invitations').execute() as unknown as Array<{ id: number }>
    await expect(assertTeamSeatAvailable(TEAM, db, { excludeInvitationId: invitation!.id })).resolves.toMatchObject({ used: 3 })
    await expect(assertTeamSeatAvailable(TEAM)).rejects.toBeInstanceOf(TeamSeatLimitError)
  })

  test('is not applied when the app sets none', async () => {
    await expect(assertTeamSeatAvailable(TEAM)).resolves.toMatchObject({ limit: null })
  })
})

describe('managing the team\'s people', () => {
  /** A request on `/api/teams/{id}/members/{memberId}` or `/invitations/{invitationId}`. */
  function on(userId: number | undefined, params: Record<string, number>, body: Record<string, unknown> = {}): any {
    return { ...request(userId, TEAM, body), getParam: (name: string) => (name in params ? String(params[name]) : undefined) }
  }
  async function memberId(userId: number): Promise<number> {
    const [row] = await db.unsafe(`SELECT id FROM team_members WHERE team_id = ${TEAM} AND user_id = ${userId}`).execute() as unknown as Array<{ id: number }>
    return row!.id
  }

  test('a member whose role does not manage the team cannot change roles or remove anyone', async () => {
    const viewerSelf = await UpdateTeamMemberAction.handle(on(VIEWER, { id: TEAM, memberId: await memberId(VIEWER) }, { role: 'admin' })) as Response
    expect(viewerSelf.status).toBe(403)
    const removeOwner = await RemoveTeamMemberAction.handle(on(VIEWER, { id: TEAM, memberId: await memberId(OWNER) })) as Response
    expect(removeOwner.status).toBe(403)
    const invite = await InviteTeamMemberAction.handle(on(DEV, { id: TEAM }, { email: 'friend@example.com', role: 'admin' })) as Response
    expect(invite.status).toBe(403)
    expect(await roles()).toEqual({ [OWNER]: 'owner', [DEV]: 'developer', [VIEWER]: 'viewer' })
    const [count] = await db.unsafe('SELECT count(*) AS c FROM team_invitations').execute() as unknown as Array<{ c: number }>
    expect(count?.c).toBe(0)
  })

  test('someone outside the team learns nothing about it', async () => {
    const res = await UpdateTeamMemberAction.handle(on(99, { id: TEAM, memberId: await memberId(VIEWER) }, { role: 'admin' })) as Response
    expect(res.status).toBe(404)
    expect((await UpdateTeamMemberAction.handle(on(undefined, { id: TEAM, memberId: 1 }))) as Response).toHaveProperty('status', 401)
  })

  test('owners and admins change roles and remove members, but never the owner', async () => {
    // A change answers the member (the router sends it as JSON); a refusal is a Response.
    expect(await UpdateTeamMemberAction.handle(on(OWNER, { id: TEAM, memberId: await memberId(DEV) }, { role: 'admin' }))).toMatchObject({ member: { role: 'admin' } })
    // The admin now manages the team's people, below the owner.
    expect(await UpdateTeamMemberAction.handle(on(DEV, { id: TEAM, memberId: await memberId(VIEWER) }, { role: 'billing' }))).toMatchObject({ member: { role: 'billing' } })
    const owner = await UpdateTeamMemberAction.handle(on(DEV, { id: TEAM, memberId: await memberId(OWNER) }, { role: 'viewer' })) as Response
    expect(owner.status).toBe(409)
    const granted = await UpdateTeamMemberAction.handle(on(DEV, { id: TEAM, memberId: await memberId(VIEWER) }, { role: 'owner' })) as Response
    expect(granted.status).toBe(422)
    const removed = await RemoveTeamMemberAction.handle(on(DEV, { id: TEAM, memberId: await memberId(VIEWER) })) as Response
    expect(removed.status).toBe(204)
    expect(await roles()).toEqual({ [OWNER]: 'owner', [DEV]: 'admin' })
  })

  test('a manager revokes an invitation; a member who does not manage the team cannot', async () => {
    await db.unsafe(`INSERT INTO team_invitations (team_id, email, role, status, token_hash, expires_at) VALUES (${TEAM}, 'a@example.com', 'viewer', 'pending', 'hash', '2999-01-01 00:00:00')`).execute()
    const [invitation] = await db.unsafe('SELECT id FROM team_invitations').execute() as unknown as Array<{ id: number }>
    expect(((await RevokeTeamInvitationAction.handle(on(VIEWER, { id: TEAM, invitationId: invitation!.id }))) as Response).status).toBe(403)
    expect(((await RevokeTeamInvitationAction.handle(on(OWNER, { id: TEAM, invitationId: invitation!.id }))) as Response).status).toBe(204)
    const [revoked] = await db.unsafe('SELECT status FROM team_invitations').execute() as unknown as Array<{ status: string }>
    expect(revoked?.status).toBe('revoked')
  })

  test('the managing roles come from config, always with the owner and only real roles', () => {
    expect(teamManagerRoles()).toEqual(['owner', 'admin'])
    auth.teams = { ...auth.teams, managers: ['billing', 'nobody'] }
    try {
      expect(teamManagerRoles()).toEqual(['owner', 'billing'])
    }
    finally {
      delete auth.teams.managers
    }
  })

  test('the team models publish no writes of their own', async () => {
    for (const name of ['TeamMember', 'TeamInvitation', 'Team']) {
      const { default: model } = await import(`../../Models/${name}`) as { default: { traits?: { useApi?: { routes?: string[] } } } }
      expect(model.traits?.useApi?.routes).toEqual(['index', 'show'])
    }
  })

  test('files each change to the team\'s people in the team\'s feed, and nothing for a refusal', async () => {
    const start = await lastFeedId()
    await UpdateTeamMemberAction.handle(on(OWNER, { id: TEAM, memberId: await memberId(DEV) }, { role: 'admin' }))
    await UpdateTeamMemberAction.handle(on(VIEWER, { id: TEAM, memberId: await memberId(DEV) }, { role: 'viewer' }))
    await RemoveTeamMemberAction.handle(on(OWNER, { id: TEAM, memberId: await memberId(VIEWER) }))
    await db.unsafe(`INSERT INTO team_invitations (team_id, email, role, status, token_hash, expires_at) VALUES (${TEAM}, 'b@example.com', 'viewer', 'pending', 'hash-b', '2999-01-01 00:00:00')`).execute()
    const [invitation] = await db.unsafe('SELECT id FROM team_invitations WHERE email = \'b@example.com\'').execute() as unknown as Array<{ id: number }>
    await RevokeTeamInvitationAction.handle(on(OWNER, { id: TEAM, invitationId: invitation!.id }))

    const rows = await feed(start)
    expect(rows.map(row => row.type)).toEqual(['team.member_updated', 'team.member_removed', 'team.invitation_revoked'])
    expect(JSON.parse(rows[0]!.changes!)).toEqual({ role: { from: 'developer', to: 'admin' } })
    expect(JSON.parse(rows[1]!.properties!)).toEqual({ user_id: VIEWER, role: 'viewer' })
    expect(JSON.parse(rows[2]!.properties!)).toEqual({ email: 'b@example.com', role: 'viewer' })
    expect(rows.map(row => `${row.properties} ${row.changes}`).join(' ')).not.toContain('hash')
  })

  test('files a resent invitation, whose old link stops working, in the team\'s feed', async () => {
    await db.unsafe(`INSERT INTO team_invitations (team_id, email, role, status, token_hash, expires_at) VALUES (${TEAM}, 'c@example.com', 'viewer', 'pending', 'hash-c', '2999-01-01 00:00:00')`).execute()
    const [invitation] = await db.unsafe('SELECT id FROM team_invitations WHERE email = \'c@example.com\'').execute() as unknown as Array<{ id: number }>

    const refused = await lastFeedId()
    expect(((await ResendTeamInvitationAction.handle(on(VIEWER, { id: TEAM, invitationId: invitation!.id }))) as Response).status).toBe(403)
    expect(await feed(refused)).toEqual([])

    const start = await lastFeedId()
    // Delivery may fail without a mail driver (502): the token rotated all the same.
    await ResendTeamInvitationAction.handle(on(OWNER, { id: TEAM, invitationId: invitation!.id }))
    const [rotated] = await db.unsafe(`SELECT token_hash FROM team_invitations WHERE id = ${invitation!.id}`).execute() as unknown as Array<{ token_hash: string }>
    expect(rotated?.token_hash).not.toBe('hash-c')

    const rows = await feed(start)
    expect(rows.map(row => row.type)).toEqual(['team.invitation_resent'])
    expect(JSON.parse(rows[0]!.properties!)).toEqual({ email: 'c@example.com', role: 'viewer' })
    expect(rows.map(row => `${row.properties} ${row.changes}`).join(' ')).not.toContain('hash')
  })

  test('lists each member with when they last signed in', async () => {
    await db.unsafe(`UPDATE users SET last_login_at = '2026-12-01T09:30:00.000' WHERE id = ${DEV}`).execute()
    await db.unsafe(`UPDATE users SET last_login_at = NULL WHERE id <> ${DEV}`).execute()

    const people = await TeamPeopleAction.handle(on(OWNER, { id: TEAM })) as { members: Array<{ userId: number, lastActiveAt: string | null }> }
    const byUser = Object.fromEntries(people.members.map(member => [member.userId, member.lastActiveAt]))
    // Stored without an offset, read as the UTC the framework wrote.
    expect(byUser[DEV]).toBe('2026-12-01T09:30:00.000Z')
    expect(byUser[OWNER]).toBeNull()
    expect(byUser[VIEWER]).toBeNull()
  })

  test('files an ownership transfer and a member leaving', async () => {
    const start = await lastFeedId()
    const transferred = await TransferTeamOwnershipAction.handle(request(OWNER, TEAM, { user_id: DEV, password: 'correct horse battery' }))
    expect(transferred).toMatchObject({ transferred: true })
    await LeaveTeamAction.handle(request(VIEWER, TEAM))

    const rows = await feed(start)
    expect(rows.map(row => row.type)).toEqual(['team.ownership_transferred', 'team.member_left'])
    expect(JSON.parse(rows[0]!.changes!)).toEqual({ owner: { from: OWNER, to: DEV } })
  })
})

describe('membership events (stacksjs/stacks#3730)', () => {
  function on(userId: number | undefined, params: Record<string, number>, body: Record<string, unknown> = {}): any {
    return { ...request(userId, TEAM, body), getParam: (name: string) => (name in params ? String(params[name]) : undefined) }
  }

  async function memberId(userId: number): Promise<number> {
    const [row] = await db.unsafe(`SELECT id FROM team_members WHERE team_id = ${TEAM} AND user_id = ${userId}`).execute() as unknown as Array<{ id: number }>
    return row!.id
  }

  /** Run `act` and answer what each team event carried, in order. */
  async function heard(act: () => Promise<unknown>): Promise<Array<[string, unknown]>> {
    const { listen, off } = await import('@stacksjs/events')
    const names = ['team:invitation-accepted', 'team:member-updated', 'team:member-removed', 'team:ownership-transferred'] as const
    const got: Array<[string, unknown]> = []
    const hears = names.map(name => [name, (event: unknown) => { got.push([name, event]) }] as const)
    for (const [name, hear] of hears)
      listen(name, hear as never)

    try {
      await act()
    }
    finally {
      for (const [name, hear] of hears)
        off(name, hear as never)
    }

    return got
  }

  test('a role change names the member, both roles and the manager', async () => {
    const member = await memberId(DEV)
    expect(await heard(() => UpdateTeamMemberAction.handle(on(OWNER, { id: TEAM, memberId: member }, { role: 'admin' })))).toEqual([
      ['team:member-updated', { teamId: TEAM, memberId: member, userId: DEV, role: { from: 'developer', to: 'admin' }, status: null, by: OWNER }],
    ])
  })

  test('saving a member unchanged, or a refused change, announces nothing', async () => {
    const member = await memberId(DEV)
    expect(await heard(() => UpdateTeamMemberAction.handle(on(OWNER, { id: TEAM, memberId: member }, { role: 'developer' })))).toEqual([])
    expect(await heard(() => UpdateTeamMemberAction.handle(on(VIEWER, { id: TEAM, memberId: member }, { role: 'admin' })))).toEqual([])
  })

  test('a removal and a departure each say who went and how', async () => {
    expect(await heard(async () => RemoveTeamMemberAction.handle(on(OWNER, { id: TEAM, memberId: await memberId(VIEWER) })))).toEqual([
      ['team:member-removed', { teamId: TEAM, userId: VIEWER, role: 'viewer', removedBy: OWNER, left: false, by: OWNER }],
    ])
    expect(await heard(() => LeaveTeamAction.handle(request(DEV, TEAM)))).toEqual([
      ['team:member-removed', { teamId: TEAM, userId: DEV, role: 'developer', removedBy: DEV, left: true, by: DEV }],
    ])
  })

  test('a transfer names the old owner, the new one and the role the old one keeps', async () => {
    expect(await heard(() => TransferTeamOwnershipAction.handle(request(OWNER, TEAM, { user_id: DEV, password: 'correct horse battery' })))).toEqual([
      ['team:ownership-transferred', { teamId: TEAM, from: OWNER, to: DEV, previousOwnerRole: 'admin' }],
    ])
  })
})

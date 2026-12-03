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
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, password TEXT)').execute()
  await db.unsafe(`INSERT INTO users (id, email, password) VALUES (${OWNER}, 'owner@example.com', '${hash}'), (${DEV}, 'dev@example.com', '${hash}'), (${VIEWER}, 'viewer@example.com', '${hash}')`).execute()
  // The runtime-owned auth tables (passkey ceremonies among them), as `buddy migrate` creates them.
  const migrated = await migrateAuthTables()
  if (!migrated.success)
    throw new Error(`auth tables failed to migrate: ${migrated.error}`)
  await db.unsafe('CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT, member_count INTEGER, updated_at TEXT)').execute()
  await db.unsafe(`INSERT INTO teams (id, name, member_count) VALUES (${TEAM}, 'Maps', 3)`).execute()
  await db.unsafe('CREATE TABLE team_members (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, team_id INTEGER, user_id INTEGER, role TEXT, status TEXT, created_at TEXT, updated_at TEXT)').execute()
  await db.unsafe('CREATE TABLE team_invitations (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, team_id INTEGER, email TEXT, role TEXT, token_hash TEXT, pending_key TEXT, invited_by_user_id INTEGER, status TEXT, delivery_status TEXT, expires_at TEXT, created_at TEXT, updated_at TEXT)').execute()
})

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

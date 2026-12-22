import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

/**
 * stacksjs/stacks#3730: Team membership changes dispatch typed events after
 * their database transactions commit (and not at all when rolled back).
 */

const DB_PATH = join(tmpdir(), `stacks-team-events-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'test'

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
const { config } = await import('@stacksjs/config')
const { defineListener, listen, off } = await import('@stacksjs/events')
const { makeHash } = await import('@stacksjs/security')
const { hashInvitationToken } = await import('../Dashboard/Teams/team-records')
const { default: AcceptInvitationAction } = await import('./AcceptInvitationAction')
const { default: UpdateTeamMemberAction } = await import('./UpdateTeamMemberAction')
const { default: RemoveTeamMemberAction } = await import('./RemoveTeamMemberAction')
const { default: LeaveTeamAction } = await import('./LeaveTeamAction')
const { default: TransferTeamOwnershipAction } = await import('./TransferTeamOwnershipAction')

const TEAM = 1
const OWNER = 1
const ADMIN = 2
const MEMBER = 3
const INVITEE = 4

const auth = config.auth as Record<string, any>
const teamsBefore = auth.teams

interface CapturedEvent {
  event: string
  payload: unknown
}

let captured: CapturedEvent[] = []
const unsubscribers: Array<() => void> = []

function subscribeAll(): void {
  const events = [
    'team:invitation-accepted',
    'team:member-updated',
    'team:member-role-changed',
    'team:member-removed',
    'team:ownership-transferred',
  ] as const
  for (const name of events) {
    const handler = (payload: unknown) => {
      captured.push({ event: name, payload })
    }
    listen(name, handler as never)
    unsubscribers.push(() => off(name, handler as never))
  }
}

function makeRequest(
  userId: number | undefined,
  params: Record<string, string>,
  body: Record<string, unknown> = {},
): any {
  return {
    _authenticatedUser: userId ? { id: userId } : undefined,
    getParam: (name: string) => params[name],
    all: () => body,
    user: async () => (userId ? { id: userId } : undefined),
    cookie: () => undefined,
    cookies: { get: () => null },
    headers: new Headers(),
    url: 'http://localhost/',
  }
}

beforeAll(async () => {
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(`${DB_PATH}${suffix}`))
      unlinkSync(`${DB_PATH}${suffix}`)
  }
  const release = await acquireDbConfigLock()
  try {
    await ensureDatabaseConfigLoaded()
    initializeDbConfig({
      app: { env: 'test' },
      database: { default: 'sqlite', connections: { sqlite: { database: DB_PATH, prefix: '' } } },
    })
  }
  finally {
    release()
  }

  auth.teams = { roles: ['owner', 'admin', 'member', 'viewer'] }
  const hash = await makeHash('correct horse battery', { algorithm: 'bcrypt' })
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, email TEXT, password TEXT)').execute()
  await db.unsafe(`INSERT INTO users (id, name, email, password) VALUES
    (${OWNER}, 'Owner', 'owner@example.com', '${hash}'),
    (${ADMIN}, 'Admin', 'admin@example.com', '${hash}'),
    (${MEMBER}, 'Member', 'member@example.com', '${hash}'),
    (${INVITEE}, 'Ada', 'ada@example.com', '${hash}')`).execute()
  await db.unsafe('CREATE TABLE teams (id INTEGER PRIMARY KEY, uuid TEXT, name TEXT, member_count INTEGER, status TEXT, created_at TEXT, updated_at TEXT)').execute()
  await db.unsafe(`INSERT INTO teams (id, name, member_count) VALUES (${TEAM}, 'Acme', 3)`).execute()
  await db.unsafe('CREATE TABLE team_members (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, team_id INTEGER, user_id INTEGER, role TEXT, status TEXT, created_at TEXT, updated_at TEXT)').execute()
  await db.unsafe('CREATE TABLE team_invitations (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, team_id INTEGER, email TEXT, role TEXT, token_hash TEXT, pending_key TEXT, invited_by_user_id INTEGER, accepted_by_user_id INTEGER, accepted_at TEXT, status TEXT, delivery_status TEXT, delivery_error TEXT, delivered_at TEXT, expires_at TEXT, created_at TEXT, updated_at TEXT)').execute()
  await db.unsafe('CREATE TABLE activities (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, description TEXT, subject_type TEXT, subject_id INTEGER, properties TEXT, causer TEXT, user_id INTEGER, ip_address TEXT, team_id INTEGER, request_id TEXT, changes TEXT, created_at TEXT, updated_at TEXT)').execute()
})

beforeEach(async () => {
  captured = []
  subscribeAll()
  await db.unsafe('DELETE FROM team_members').execute()
  await db.unsafe('DELETE FROM team_invitations').execute()
  await db.unsafe(`INSERT INTO team_members (id, team_id, user_id, role, status) VALUES
    (10, ${TEAM}, ${OWNER}, 'owner', 'active'),
    (20, ${TEAM}, ${ADMIN}, 'admin', 'active'),
    (30, ${TEAM}, ${MEMBER}, 'member', 'active')`).execute()
})

afterEach(() => {
  while (unsubscribers.length > 0)
    unsubscribers.pop()?.()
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

describe('team membership events (stacksjs/stacks#3730)', () => {
  test('AcceptInvitationAction dispatches team:invitation-accepted after commit', async () => {
    const rawToken = 'accept-token-123'
    const expiresAt = new Date(Date.now() + 3600_000).toISOString().slice(0, 19).replace('T', ' ')
    await db.unsafe(
      `INSERT INTO team_invitations (id, team_id, email, role, token_hash, pending_key, invited_by_user_id, status, expires_at)
       VALUES (77, ${TEAM}, 'ada@example.com', 'admin', '${hashInvitationToken(rawToken)}', '${TEAM}:ada@example.com', ${OWNER}, 'pending', '${expiresAt}')`,
    ).execute()

    const authSpy = spyOn(await import('@stacksjs/auth'), 'resolveAuthenticatedUser').mockResolvedValue({ id: INVITEE } as never)
    let res
    try {
      res = await AcceptInvitationAction.handle(makeRequest(INVITEE, { token: rawToken }))
    }
    finally {
      authSpy.mockRestore()
    }
    expect(res).toEqual({ accepted: true, alreadyMember: false, teamId: TEAM })
    expect(captured).toEqual([
      {
        event: 'team:invitation-accepted',
        payload: {
          teamId: TEAM,
          invitationId: 77,
          userId: INVITEE,
          email: 'ada@example.com',
          role: 'admin',
          invitedBy: OWNER,
        },
      },
    ])
  })

  test('AcceptInvitationAction does not dispatch team:invitation-accepted when already an active member', async () => {
    const rawToken = 'reaccept-token-123'
    const expiresAt = new Date(Date.now() + 3600_000).toISOString().slice(0, 19).replace('T', ' ')
    await db.unsafe(
      `INSERT INTO team_invitations (id, team_id, email, role, token_hash, pending_key, invited_by_user_id, status, expires_at)
       VALUES (78, ${TEAM}, 'member@example.com', 'admin', '${hashInvitationToken(rawToken)}', '${TEAM}:member@example.com', ${OWNER}, 'pending', '${expiresAt}')`,
    ).execute()

    const authSpy = spyOn(await import('@stacksjs/auth'), 'resolveAuthenticatedUser').mockResolvedValue({ id: MEMBER } as never)
    let res
    try {
      res = await AcceptInvitationAction.handle(makeRequest(MEMBER, { token: rawToken }))
    }
    finally {
      authSpy.mockRestore()
    }
    expect(res).toEqual({ accepted: true, alreadyMember: true, teamId: TEAM })
    expect(captured).toEqual([])
  })

  test('UpdateTeamMemberAction dispatches team:member-updated and team:member-role-changed appropriately', async () => {
    // Role change: member -> admin
    const res = await UpdateTeamMemberAction.handle(
      makeRequest(OWNER, { id: String(TEAM), memberId: '30' }, { role: 'admin' }),
    )
    expect(res).toEqual({ member: { id: 30, role: 'admin', status: 'active' } })
    expect(captured).toEqual([
      {
        event: 'team:member-updated',
        payload: {
          teamId: TEAM,
          memberId: 30,
          userId: MEMBER,
          role: { from: 'member', to: 'admin' },
          status: null,
          by: OWNER,
        },
      },
      {
        event: 'team:member-role-changed',
        payload: {
          teamId: TEAM,
          userId: MEMBER,
          from: 'member',
          to: 'admin',
          changedBy: OWNER,
        },
      },
    ])

    // Changing only status dispatches team:member-updated (not team:member-role-changed)
    captured = []
    await UpdateTeamMemberAction.handle(
      makeRequest(OWNER, { id: String(TEAM), memberId: '30' }, { role: 'admin', status: 'suspended' }),
    )
    expect(captured).toEqual([
      {
        event: 'team:member-updated',
        payload: {
          teamId: TEAM,
          memberId: 30,
          userId: MEMBER,
          role: null,
          status: { from: 'active', to: 'suspended' },
          by: OWNER,
        },
      },
    ])

    // Saving unchanged role and status announces nothing
    captured = []
    await UpdateTeamMemberAction.handle(
      makeRequest(OWNER, { id: String(TEAM), memberId: '30' }, { role: 'admin', status: 'suspended' }),
    )
    expect(captured).toEqual([])
  })

  test('RemoveTeamMemberAction dispatches team:member-removed with left: false', async () => {
    const res = await RemoveTeamMemberAction.handle(
      makeRequest(ADMIN, { id: String(TEAM), memberId: '30' }),
    )
    expect((res as Response).status).toBe(204)
    expect(captured).toEqual([
      {
        event: 'team:member-removed',
        payload: {
          teamId: TEAM,
          userId: MEMBER,
          role: 'member',
          removedBy: ADMIN,
          by: ADMIN,
          left: false,
        },
      },
    ])
  })

  test('LeaveTeamAction dispatches team:member-removed with left: true', async () => {
    const res = await LeaveTeamAction.handle(makeRequest(MEMBER, { id: String(TEAM) }))
    expect((res as Response).status).toBe(200)
    expect(captured).toEqual([
      {
        event: 'team:member-removed',
        payload: {
          teamId: TEAM,
          userId: MEMBER,
          role: 'member',
          removedBy: MEMBER,
          by: MEMBER,
          left: true,
        },
      },
    ])
  })

  test('TransferTeamOwnershipAction dispatches team:ownership-transferred', async () => {
    const res = await TransferTeamOwnershipAction.handle(
      makeRequest(OWNER, { id: String(TEAM) }, { user_id: ADMIN, password: 'correct horse battery' }),
    )
    expect(res).toEqual({ transferred: true, teamId: TEAM, ownerId: ADMIN, previousOwnerRole: 'admin' })
    expect(captured).toEqual([
      {
        event: 'team:ownership-transferred',
        payload: {
          teamId: TEAM,
          from: OWNER,
          to: ADMIN,
          previousOwnerRole: 'admin',
        },
      },
    ])
  })

  test('a throwing listener is logged and does not break the committed action', async () => {
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    const warnSpy = spyOn(console, 'warn').mockImplementation(() => {})
    const boom = () => {
      throw new Error('listener boom')
    }
    listen('team:member-removed', boom as never)
    unsubscribers.push(() => off('team:member-removed', boom as never))
    try {
      const res = await LeaveTeamAction.handle(makeRequest(MEMBER, { id: String(TEAM) }))
      expect((res as Response).status).toBe(200)
      expect(errorSpy.mock.calls.length + warnSpy.mock.calls.length).toBeGreaterThanOrEqual(1)
      expect(captured).toHaveLength(1)
    }
    finally {
      errorSpy.mockRestore()
      warnSpy.mockRestore()
    }
  })

  test('does not dispatch team events when a surrounding transaction rolls back', async () => {
    await expect(
      db.transaction(async () => {
        const res = await LeaveTeamAction.handle(makeRequest(MEMBER, { id: String(TEAM) }))
        expect((res as Response).status).toBe(200)
        // Buffered until outer transaction commits
        expect(captured).toEqual([])
        throw new Error('force rollback')
      }),
    ).rejects.toThrow('force rollback')

    expect(captured).toEqual([])
  })

  test('defineListener types team:* listeners cleanly', () => {
    const listener = defineListener({
      listensTo: 'team:member-removed',
      handle: (payload) => {
        const summary = `${payload.teamId}:${payload.userId}:${payload.role}:${payload.left}`
        expect(summary).toBe('1:3:member:false')
      },
    })
    listener.handle({ teamId: 1, userId: 3, role: 'member', removedBy: 2, by: 2, left: false }, 'team:member-removed')
  })
})

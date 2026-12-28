import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

/**
 * A user's team list, renaming a team and deleting one, against a real SQLite
 * database. Deleting is the owner's alone, behind their password and the
 * team's name typed back, and `auth.teams.beforeDelete` may refuse it.
 */

const DB_PATH = join(tmpdir(), `stacks-team-settings-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'test'

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig, migrateAuthTables } = await import('@stacksjs/database')
const { config } = await import('@stacksjs/config')
const { makeHash } = await import('@stacksjs/security')
const { HttpError } = await import('@stacksjs/error-handling')
const { default: AcceptInvitationAction } = await import('./AcceptInvitationAction')
const { hashInvitationToken } = await import('../Dashboard/Teams/team-records')
const { default: LeaveTeamAction } = await import('./LeaveTeamAction')
const { default: SwitchTeamAction } = await import('./SwitchTeamAction')
const { default: ListTeamsAction } = await import('./ListTeamsAction')
const { default: CreateTeamAction, teamDescription } = await import('./CreateTeamAction')
const { default: UpdateTeamAction, teamName } = await import('./UpdateTeamAction')
const { default: DeleteTeamAction } = await import('./DeleteTeamAction')

const OWNER = 1
const ADMIN = 2
const VIEWER = 3
const auth = config.auth as Record<string, any>
const teamsBefore = auth.teams
let refuseDelete = false
const beforeDeleteCalls: number[] = []

function request(userId: number | undefined, teamId: number, body: Record<string, unknown> = {}, cookie?: number): any {
  return {
    _authenticatedUser: userId ? { id: userId } : undefined,
    getParam: (name: string) => (name === 'id' ? String(teamId) : undefined),
    get: (name: string) => body[name],
    all: () => body,
    user: async () => (userId ? { id: userId } : undefined),
    cookies: { get: (name: string) => (name === 'active_team' && cookie ? String(cookie) : null) },
    headers: new Headers(),
    url: 'http://localhost/',
  }
}
const run = async (action: { handle: (r: any) => unknown }, r: any): Promise<{ status: number, body: any }> => {
  const result = await action.handle(r)
  if (result instanceof Response)
    return { status: result.status, body: await result.json() }
  return { status: 200, body: result }
}
const count = async (sql: string) => ((await db.unsafe(sql).execute() as unknown as Array<{ n: number }>)[0]!.n)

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
  auth.teams = {
    roles: ['owner', 'admin', 'member', 'viewer'],
    beforeDelete: async (teamId: number) => {
      beforeDeleteCalls.push(teamId)
      if (refuseDelete)
        throw new HttpError(409, 'Cancel the paid plan before deleting the team.')
    },
  }
  const hash = await makeHash('correct horse battery', { algorithm: 'bcrypt' })
  await db.unsafe('CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, password TEXT)').execute()
  await db.unsafe(`INSERT INTO users (id, email, password) VALUES (${OWNER}, 'owner@example.com', '${hash}'), (${ADMIN}, 'admin@example.com', '${hash}'), (${VIEWER}, 'viewer@example.com', '${hash}')`).execute()
  const migrated = await migrateAuthTables()
  if (!migrated.success)
    throw new Error(`auth tables failed to migrate: ${migrated.error}`)
  await db.unsafe('CREATE TABLE teams (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, name TEXT, description TEXT, member_count INTEGER, status TEXT, created_at TEXT, updated_at TEXT)').execute()
  await db.unsafe('CREATE TABLE team_members (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, team_id INTEGER, user_id INTEGER, role TEXT, status TEXT, created_at TEXT, updated_at TEXT)').execute()
  await db.unsafe('CREATE TABLE team_invitations (id INTEGER PRIMARY KEY AUTOINCREMENT, uuid TEXT, team_id INTEGER, email TEXT, role TEXT, token_hash TEXT, pending_key TEXT, invited_by_user_id INTEGER, status TEXT, delivery_status TEXT, accepted_by_user_id INTEGER, accepted_at TEXT, expires_at TEXT, created_at TEXT, updated_at TEXT)').execute()
  await db.unsafe('CREATE TABLE activities (id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT, description TEXT, subject_type TEXT, subject_id INTEGER, properties TEXT, causer TEXT, user_id INTEGER, ip_address TEXT, team_id INTEGER, request_id TEXT, changes TEXT, created_at TEXT, updated_at TEXT)').execute()
  await db.unsafe('CREATE TABLE campaigns (id INTEGER PRIMARY KEY, team_id INTEGER REFERENCES teams(id))').execute()
  await db.unsafe('CREATE TABLE campaign_sends (id INTEGER PRIMARY KEY, campaign_id INTEGER REFERENCES campaigns(id))').execute()
  await db.unsafe('CREATE TABLE consent_events (id INTEGER PRIMARY KEY, team_id INTEGER REFERENCES teams(id))').execute()
  await db.unsafe('CREATE TABLE projects (id INTEGER PRIMARY KEY, team_id INTEGER REFERENCES teams)').execute()
})

beforeEach(async () => {
  refuseDelete = false
  beforeDeleteCalls.length = 0
  for (const table of ['campaign_sends', 'campaigns', 'consent_events', 'projects', 'teams', 'team_members', 'team_invitations', 'activities'])
    await db.unsafe(`DELETE FROM ${table}`).execute()
  await db.unsafe(`INSERT INTO teams (id, name, member_count) VALUES (1, 'Maps', 3), (2, 'Atlas', 1)`).execute()
  await db.unsafe(`INSERT INTO team_members (team_id, user_id, role, status) VALUES (1, ${OWNER}, 'owner', 'active'), (1, ${ADMIN}, 'admin', 'active'), (1, ${VIEWER}, 'viewer', 'active'), (2, ${VIEWER}, 'owner', 'active')`).execute()
  await db.unsafe(`INSERT INTO team_invitations (team_id, email, role, status) VALUES (1, 'new@example.com', 'member', 'pending')`).execute()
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

describe('the team list', () => {
  test('a removed team cannot stay current when an old membership remains', async () => {
    await db.unsafe('DELETE FROM teams WHERE id = 2').execute()
    const listed = await run(ListTeamsAction, request(VIEWER, 0, {}, 2))
    expect(listed.body).toEqual({ current: 1, data: [{ id: 1, name: 'Maps', role: 'viewer', current: true }] })
  })

  test('the switcher accepts only decimal team identifiers', async () => {
    for (const id of ['0x1', '1e0', '1.0']) {
      const result = await run(SwitchTeamAction, { ...request(VIEWER, 1), getParam: () => id })
      expect(result.status).toBe(404)
    }
    expect((await run(SwitchTeamAction, request(VIEWER, 1))).status).toBe(200)
  })

  test('teams with identical names keep a consistent order by ID', async () => {
    await db.unsafe("INSERT INTO teams (id, name) VALUES (4, 'Atlas'), (3, 'Atlas')").execute()
    await db.unsafe("INSERT INTO team_members (team_id, user_id, role, status) VALUES (4, 3, 'viewer', 'active'), (3, 3, 'viewer', 'active')").execute()
    const listed = await run(ListTeamsAction, request(VIEWER, 0))
    expect(listed.body.data.map((row: { id: number }) => row.id)).toEqual([2, 3, 4, 1])
  })

  test('lists the user\'s teams by name with their role, and marks the current one', async () => {
    const listed = await run(ListTeamsAction, request(VIEWER, 0))
    expect(listed.body.data).toEqual([
      { id: 2, name: 'Atlas', role: 'owner', current: true },
      { id: 1, name: 'Maps', role: 'viewer', current: false },
    ])
    // The switcher's cookie decides which is current.
    const switched = await run(ListTeamsAction, request(VIEWER, 0, {}, 1))
    expect(switched.body.current).toBe(1)
    expect((await run(ListTeamsAction, request(undefined, 0))).status).toBe(401)
  })
})

describe('creating a team', () => {
  test('creates the team and active owner membership atomically, pins active_team, logs activity, and dispatches team:created', async () => {
    const { listen, off } = await import('@stacksjs/events')
    const heard: unknown[] = []
    const hear = (event: unknown): void => { heard.push(event) }
    listen('team:created', hear as never)

    let res: Response
    try {
      res = await CreateTeamAction.handle(request(ADMIN, 0, { name: '  Projects   HQ ', description: 'Shared workspace' })) as Response
    }
    finally {
      off('team:created', hear as never)
    }

    expect(res.status).toBe(201)
    const body = await res.json() as { id: number, uuid: string, name: string, description: string, role: string, current: boolean }
    expect(body.id).toBeGreaterThan(2)
    expect(body.uuid).toMatch(/^[0-9a-f-]{36}$/i)
    expect(body.name).toBe('Projects HQ')
    expect(body.description).toBe('Shared workspace')
    expect(body.role).toBe('owner')
    expect(body.current).toBe(true)
    expect(res.headers.get('set-cookie')).toContain(`active_team=${body.id}`)

    const teamRows = await db.unsafe(`SELECT name, description, member_count, status FROM teams WHERE id = ${body.id}`).execute() as unknown as Array<{ name: string, description: string, member_count: number, status: string }>
    expect(teamRows).toEqual([{ name: 'Projects HQ', description: 'Shared workspace', member_count: 1, status: 'active' }])

    const memberRows = await db.unsafe(`SELECT user_id, role, status FROM team_members WHERE team_id = ${body.id}`).execute() as unknown as Array<{ user_id: number, role: string, status: string }>
    expect(memberRows).toEqual([{ user_id: ADMIN, role: 'owner', status: 'active' }])

    const feed = await db.unsafe(`SELECT type, properties FROM activities WHERE team_id = ${body.id}`).execute() as unknown as Array<{ type: string, properties: string }>
    expect(feed.map(row => row.type)).toEqual(['team.created'])
    expect(JSON.parse(feed[0]!.properties)).toEqual({ name: 'Projects HQ' })
    expect(heard).toEqual([expect.objectContaining({ id: body.id, name: 'Projects HQ' })])
  })

  test('omits the active_team cookie when switch is false', async () => {
    const res = await CreateTeamAction.handle(request(OWNER, 0, { name: 'Background Team', switch: false })) as Response
    expect(res.status).toBe(201)
    expect(res.headers.get('set-cookie')).toBeNull()
    const body = await res.json() as { name: string, role: string, current: boolean }
    expect(body).toMatchObject({ name: 'Background Team', role: 'owner', current: false })
  })

  test('refuses unauthenticated callers and invalid names or descriptions', async () => {
    expect((await run(CreateTeamAction, request(undefined, 0, { name: 'Acme' }))).status).toBe(401)
    expect((await run(CreateTeamAction, request(OWNER, 0, { name: '' }))).status).toBe(422)
    expect((await run(CreateTeamAction, request(OWNER, 0, { name: '<script>' }))).status).toBe(422)
    expect((await run(CreateTeamAction, request(OWNER, 0, { name: 'x'.repeat(101) }))).status).toBe(422)
    expect((await run(CreateTeamAction, request(OWNER, 0, { name: 'Acme', description: 'x'.repeat(501) }))).status).toBe(422)
    expect((await run(CreateTeamAction, request(OWNER, 0, { name: 'Acme', description: '<b>bad</b>' }))).status).toBe(422)
    expect(teamDescription(42)).toBeNull()
    expect(await count('SELECT COUNT(*) AS n FROM teams')).toBe(2)
  })

  test('rolls back the created team if the owner membership insert is skipped', async () => {
    await db.unsafe('CREATE TRIGGER skip_create_owner BEFORE INSERT ON team_members BEGIN SELECT RAISE(IGNORE); END').execute()
    try {
      const result = await run(CreateTeamAction, request(OWNER, 0, { name: 'Orphan Team' }))
      expect(result.status).toBe(409)
      expect(await count("SELECT COUNT(*) AS n FROM teams WHERE name = 'Orphan Team'")).toBe(0)
      expect(await count('SELECT COUNT(*) AS n FROM activities')).toBe(0)
    }
    finally {
      await db.unsafe('DROP TRIGGER skip_create_owner').execute()
    }
  })

  test('reports a conflict without writing activity if the teams insert is skipped', async () => {
    await db.unsafe('CREATE TRIGGER skip_create_team BEFORE INSERT ON teams BEGIN SELECT RAISE(IGNORE); END').execute()
    try {
      const result = await run(CreateTeamAction, request(OWNER, 0, { name: 'Ghost Team' }))
      expect(result.status).toBe(409)
      expect(await count('SELECT COUNT(*) AS n FROM teams')).toBe(2)
      expect(await count('SELECT COUNT(*) AS n FROM team_members')).toBe(4)
      expect(await count('SELECT COUNT(*) AS n FROM activities')).toBe(0)
    }
    finally {
      await db.unsafe('DROP TRIGGER skip_create_team').execute()
    }
  })
})

describe('renaming a team', () => {
  test('a skipped rename reports a conflict without a false activity entry', async () => {
    await db.unsafe('CREATE TRIGGER skip_rename BEFORE UPDATE ON teams BEGIN SELECT RAISE(IGNORE); END').execute()
    try {
      expect((await run(UpdateTeamAction, request(ADMIN, 1, { name: 'Maps HQ' }))).status).toBe(409)
      expect(await count('SELECT COUNT(*) AS n FROM activities')).toBe(0)
      expect((await run(UpdateTeamAction, request(ADMIN, 1, { name: 'Maps' }))).status).toBe(200)
    }
    finally {
      await db.unsafe('DROP TRIGGER skip_rename').execute()
    }
  })

  test('a rewritten rename restores the original name and emits no activity', async () => {
    await db.unsafe("CREATE TRIGGER rewrite_name AFTER UPDATE OF name ON teams WHEN NEW.name = 'Maps HQ' BEGIN UPDATE teams SET name = 'Maps X' WHERE id = NEW.id; END").execute()
    try {
      expect((await run(UpdateTeamAction, request(ADMIN, 1, { name: 'Maps HQ' }))).status).toBe(409)
      expect(await count("SELECT COUNT(*) AS n FROM teams WHERE id = 1 AND name = 'Maps'")).toBe(1)
      expect(await count('SELECT COUNT(*) AS n FROM activities')).toBe(0)
    }
    finally {
      await db.unsafe('DROP TRIGGER rewrite_name').execute()
    }
  })

  test('a manager renames it and the change is filed', async () => {
    const renamed = await run(UpdateTeamAction, request(ADMIN, 1, { name: '  Maps   HQ ' }))
    expect(renamed).toEqual({ status: 200, body: { id: 1, name: 'Maps HQ' } })
    const feed = await db.unsafe('SELECT type, changes FROM activities WHERE team_id = 1').execute() as unknown as Array<{ type: string, changes: string }>
    expect(feed.map(row => row.type)).toEqual(['team.renamed'])
    expect(JSON.parse(feed[0]!.changes)).toEqual({ name: { from: 'Maps', to: 'Maps HQ' } })
  })

  test('a viewer cannot, a stranger learns nothing, and a bad name is a field error', async () => {
    expect((await run(UpdateTeamAction, request(VIEWER, 1, { name: 'Mine' }))).status).toBe(403)
    expect((await run(UpdateTeamAction, request(ADMIN, 2, { name: 'Mine' }))).status).toBe(404)
    expect((await run(UpdateTeamAction, request(ADMIN, 1, { name: '' }))).status).toBe(422)
    expect(teamName('x'.repeat(101))).toBeNull()
    expect(teamName('<script>')).toBeNull()
  })
})

describe('deleting a team', () => {
  const confirm = { name: 'Maps', password: 'correct horse battery' }

  test('a rename during the delete hook invalidates the typed name', async () => {
    const hook = auth.teams.beforeDelete
    try {
      auth.teams.beforeDelete = () => db.unsafe("UPDATE teams SET name = 'Maps HQ' WHERE id = 1").execute()
      const result = await run(DeleteTeamAction, request(OWNER, 1, confirm))
      expect(result.status).toBe(409)
      expect(await count('SELECT COUNT(*) AS n FROM team_members WHERE team_id = 1')).toBe(3)
    }
    finally {
      auth.teams.beforeDelete = hook
    }
  })

  for (const table of ['team_invitations', 'team_members']) {
    test(`a skipped ${table} cleanup keeps the team intact`, async () => {
      await db.unsafe(`CREATE TRIGGER skip_cleanup BEFORE DELETE ON ${table} BEGIN SELECT RAISE(IGNORE); END`).execute()
      try {
        expect((await run(DeleteTeamAction, request(OWNER, 1, confirm))).status).toBe(409)
        expect(await count('SELECT COUNT(*) AS n FROM teams WHERE id = 1')).toBe(1)
        expect(await count('SELECT COUNT(*) AS n FROM team_members WHERE team_id = 1')).toBe(3)
        expect(await count('SELECT COUNT(*) AS n FROM team_invitations WHERE team_id = 1')).toBe(1)
        expect(await count('SELECT COUNT(*) AS n FROM activities')).toBe(0)
      }
      finally {
        await db.unsafe('DROP TRIGGER skip_cleanup').execute()
      }
    })
  }

  test('a skipped deletion rolls back the membership and invitation cleanup', async () => {
    await db.unsafe('CREATE TRIGGER skip_delete BEFORE DELETE ON teams BEGIN SELECT RAISE(IGNORE); END').execute()
    try {
      expect((await run(DeleteTeamAction, request(OWNER, 1, confirm))).status).toBe(409)
      expect(await count('SELECT COUNT(*) AS n FROM team_members WHERE team_id = 1')).toBe(3)
      expect(await count('SELECT COUNT(*) AS n FROM team_invitations WHERE team_id = 1')).toBe(1)
      expect(await count('SELECT COUNT(*) AS n FROM activities')).toBe(0)
    }
    finally {
      await db.unsafe('DROP TRIGGER skip_delete').execute()
    }
  })

  test('ownership transferred during the delete hook preserves the new owner’s team', async () => {
    const hook = auth.teams.beforeDelete
    try {
      auth.teams.beforeDelete = () => db.unsafe("UPDATE team_members SET role = CASE user_id WHEN 2 THEN 'owner' ELSE 'admin' END WHERE team_id = 1 AND user_id IN (1, 2)").execute()
      expect((await run(DeleteTeamAction, request(OWNER, 1, confirm))).status).toBe(409)
      expect(await count("SELECT COUNT(*) AS n FROM team_members WHERE team_id = 1 AND role = 'owner' AND user_id = 2")).toBe(1)
    }
    finally {
      auth.teams.beforeDelete = hook
    }
  })

  test('deleting a different team preserves the pinned workspace', async () => {
    await db.unsafe("INSERT INTO team_members (team_id, user_id, role, status) VALUES (2, 1, 'viewer', 'active')").execute()
    const result = await DeleteTeamAction.handle(request(OWNER, 1, confirm, 2)) as Response
    expect(result.status).toBe(200)
    expect(result.headers.get('set-cookie')).toBeNull()
  })

  test('only the owner, with their password and the name typed back', async () => {
    expect((await run(DeleteTeamAction, request(ADMIN, 1, confirm))).status).toBe(403)
    expect((await run(DeleteTeamAction, request(OWNER, 2, confirm))).status).toBe(404)
    expect((await run(DeleteTeamAction, request(OWNER, 1, { ...confirm, name: 'maps' }))).status).toBe(422)
    expect((await run(DeleteTeamAction, request(OWNER, 1, { ...confirm, password: 'wrong' }))).status).toBe(403)
    expect(beforeDeleteCalls).toEqual([])
    expect(await count('SELECT COUNT(*) AS n FROM teams WHERE id = 1')).toBe(1)
  })

  test('the application may refuse, and nothing is removed', async () => {
    refuseDelete = true
    expect(await run(DeleteTeamAction, request(OWNER, 1, confirm))).toEqual({ status: 409, body: { message: 'Cancel the paid plan before deleting the team.' } })
    expect(await count('SELECT COUNT(*) AS n FROM team_members WHERE team_id = 1')).toBe(3)
  })

  test('removes the team, its members and invitations, files it and clears the switcher', async () => {
    const result = await DeleteTeamAction.handle(request(OWNER, 1, confirm)) as Response
    expect(result.status).toBe(200)
    expect(result.headers.get('set-cookie')).toContain('active_team=;')
    expect(beforeDeleteCalls).toEqual([1])
    expect(await count('SELECT COUNT(*) AS n FROM teams WHERE id = 1')).toBe(0)
    expect(await count('SELECT COUNT(*) AS n FROM team_members WHERE team_id = 1')).toBe(0)
    expect(await count('SELECT COUNT(*) AS n FROM team_invitations WHERE team_id = 1')).toBe(0)
    // Another team is untouched.
    expect(await count('SELECT COUNT(*) AS n FROM team_members WHERE team_id = 2')).toBe(1)
    const feed = await db.unsafe('SELECT type, properties FROM activities WHERE team_id = 1').execute() as unknown as Array<{ type: string, properties: string }>
    expect(feed.map(row => row.type)).toEqual(['team.deleted'])
    expect(JSON.parse(feed[0]!.properties)).toMatchObject({ name: 'Maps' })
  })

  test('deletes framework children in reference order and retains consent without the team', async () => {
    expect(await db.unsafe('PRAGMA foreign_keys').execute()).toEqual([{ foreign_keys: 1 }])
    await db.unsafe('INSERT INTO campaigns (id, team_id) VALUES (10, 1), (20, 2)').execute()
    await db.unsafe('INSERT INTO campaign_sends (id, campaign_id) VALUES (11, 10), (21, 20)').execute()
    await db.unsafe('INSERT INTO consent_events (id, team_id) VALUES (1, 1), (2, 2)').execute()
    expect(await run(DeleteTeamAction, request(OWNER, 1, confirm))).toEqual({ status: 200, body: { deleted: true, teamId: 1 } })
    expect(await db.unsafe('SELECT id FROM campaigns ORDER BY id').execute()).toEqual([{ id: 20 }])
    expect(await db.unsafe('SELECT id FROM campaign_sends ORDER BY id').execute()).toEqual([{ id: 21 }])
    expect(await db.unsafe('SELECT team_id FROM consent_events ORDER BY id').execute()).toEqual([{ team_id: null }, { team_id: 2 }])
  })

  test('a referencing app table returns a named conflict and rolls back framework cleanup', async () => {
    await db.unsafe('INSERT INTO campaigns (id, team_id) VALUES (10, 1)').execute()
    await db.unsafe('INSERT INTO projects (id, team_id) VALUES (1, 1)').execute()
    const result = await run(DeleteTeamAction, request(OWNER, 1, confirm))
    expect(result.status).toBe(409)
    expect(result.body.message).toContain('config.auth.teams.beforeDelete')
    expect(result.body.tables).toEqual(['projects'])
    expect(await count('SELECT COUNT(*) AS n FROM campaigns WHERE team_id = 1')).toBe(1)
    expect(await count('SELECT COUNT(*) AS n FROM teams WHERE id = 1')).toBe(1)
    // Memberships are removed before the check, and come back with the rollback.
    expect(await count('SELECT COUNT(*) AS n FROM team_members WHERE team_id = 1')).toBe(3)
  })
})

describe('joining and leaving teams', () => {
  async function accept() {
    await db.unsafe("UPDATE team_invitations SET email = 'owner@example.com', team_id = 2, expires_at = '2099-01-01 00:00:00', token_hash = ?", [hashInvitationToken('invitation')]).execute()
    const user = spyOn(await import('@stacksjs/auth'), 'resolveAuthenticatedUser').mockResolvedValue({ id: OWNER } as never)
    try {
      return await run(AcceptInvitationAction, { ...request(OWNER, 2), getParam: () => 'invitation' })
    }
    finally {
      user.mockRestore()
    }
  }

  test('an invitation that stays pending cannot create a membership', async () => {
    await db.unsafe("CREATE TRIGGER undo_accept AFTER UPDATE OF status ON team_invitations WHEN NEW.status = 'accepted' BEGIN UPDATE team_invitations SET status = 'pending' WHERE id = NEW.id; END").execute()
    try {
      expect((await accept()).status).toBe(409)
      expect(await count('SELECT COUNT(*) AS n FROM team_members WHERE team_id = 2')).toBe(1)
      expect(await count('SELECT COUNT(*) AS n FROM team_invitations WHERE accepted_at IS NULL')).toBe(1)
    }
    finally {
      await db.unsafe('DROP TRIGGER undo_accept').execute()
    }
  })

  test('a skipped membership insert leaves the invitation available for retry', async () => {
    await db.unsafe('CREATE TRIGGER skip_join BEFORE INSERT ON team_members BEGIN SELECT RAISE(IGNORE); END').execute()
    try {
      expect((await accept()).status).toBe(409)
      expect(await count("SELECT COUNT(*) AS n FROM team_invitations WHERE status = 'pending'")).toBe(1)
      expect(await count('SELECT COUNT(*) AS n FROM activities')).toBe(0)
    }
    finally {
      await db.unsafe('DROP TRIGGER skip_join').execute()
    }

    const { listen, off } = await import('@stacksjs/events')
    const heard: unknown[] = []
    const hear = (event: unknown): void => { heard.push(event) }
    listen('team:invitation-accepted', hear)

    try {
      expect((await accept()).body).toEqual({ accepted: true, teamId: 2, alreadyMember: false })
    }
    finally {
      off('team:invitation-accepted', hear)
    }

    expect(await count('SELECT member_count AS n FROM teams WHERE id = 2')).toBe(2)
    // Announced once, after the join committed; the refused attempts above announced nothing.
    expect(heard).toEqual([expect.objectContaining({ teamId: 2, userId: OWNER, email: 'owner@example.com' })])
  })

  test('a suspended membership is not reported as an active join', async () => {
    await db.unsafe("INSERT INTO team_members (team_id, user_id, role, status) VALUES (2, 1, 'viewer', 'suspended')").execute()
    expect((await accept()).status).toBe(409)
    expect(await count("SELECT COUNT(*) AS n FROM team_invitations WHERE status = 'pending'")).toBe(1)
    expect(await count("SELECT COUNT(*) AS n FROM team_members WHERE status = 'suspended'")).toBe(1)
  })

  test('an invitation for a removed team cannot create an orphan membership', async () => {
    await db.unsafe('DELETE FROM teams WHERE id = 2').execute()
    expect((await accept()).status).toBe(409)
    expect(await count('SELECT COUNT(*) AS n FROM team_members WHERE user_id = 1 AND team_id = 2')).toBe(0)
    expect(await count("SELECT COUNT(*) AS n FROM team_invitations WHERE status = 'pending'")).toBe(1)
  })

  for (const change of ['join', 'leave']) {
    test(`a skipped member count update rolls back the ${change}`, async () => {
      await db.unsafe('CREATE TRIGGER skip_count BEFORE UPDATE OF member_count ON teams BEGIN SELECT RAISE(IGNORE); END').execute()
      try {
        const result = change === 'join' ? await accept() : await run(LeaveTeamAction, request(ADMIN, 1))
        expect(result.status).toBe(409)
        expect(await count('SELECT COUNT(*) AS n FROM team_members')).toBe(4)
        expect(await count("SELECT COUNT(*) AS n FROM team_invitations WHERE status = 'pending'")).toBe(1)
        expect(await count('SELECT COUNT(*) AS n FROM activities')).toBe(0)
      }
      finally {
        await db.unsafe('DROP TRIGGER skip_count').execute()
      }
    })
  }
})

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

/**
 * stacksjs/stacks#3589. The workspace switcher, the `team` middleware and the
 * dashboard pages must agree on the current team: the switch pins a team the
 * user belongs to, the middleware follows it, and a team the user is not in
 * is refused.
 */

const DB_PATH = join(tmpdir(), `stacks-switch-team-${process.pid}.sqlite`)
process.env.DB_CONNECTION = 'sqlite'
process.env.DB_DATABASE_PATH = DB_PATH
process.env.APP_ENV = 'test'

const { acquireDbConfigLock, db, ensureDatabaseConfigLoaded, initializeDbConfig } = await import('@stacksjs/database')
const { ACTIVE_TEAM_COOKIE, membershipInTeam, resolveMembershipForUser } = await import('@stacksjs/auth')
const { default: TeamMiddleware } = await import('../../Middleware/Team')

const ADA = 1
const OWNED = 10
const JOINED = 20
const FOREIGN = 30

/** A request as the middleware sees one: an authenticated user and the switcher's cookie. */
function requestAs(userId: number, activeTeam?: number, roles?: string): any {
  return {
    _authenticatedUser: { id: userId },
    _middlewareParams: roles ? { team: roles } : undefined,
    cookies: { get: (name: string) => (name === ACTIVE_TEAM_COOKIE && activeTeam ? String(activeTeam) : null) },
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
    initializeDbConfig({ app: { env: 'test' }, database: { default: 'sqlite', connections: { sqlite: { database: DB_PATH, prefix: '' } } } })
  }
  finally {
    release()
  }
  await db.unsafe('CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT)').execute()
  await db.unsafe('CREATE TABLE team_members (id INTEGER PRIMARY KEY AUTOINCREMENT, team_id INTEGER, user_id INTEGER, role TEXT, status TEXT)').execute()
  await db.unsafe(`INSERT INTO teams (id, name) VALUES (${OWNED}, 'Ada''s Team'), (${JOINED}, 'Analytical Engines'), (${FOREIGN}, 'Somebody Else')`).execute()
  await db.unsafe(`INSERT INTO team_members (team_id, user_id, role, status) VALUES (${OWNED}, ${ADA}, 'owner', 'active'), (${JOINED}, ${ADA}, 'member', 'active'), (${FOREIGN}, 2, 'owner', 'active')`).execute()
})

afterAll(() => {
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

describe('the current team', () => {
  test('is the highest-priority membership until the user switches', async () => {
    expect(await resolveMembershipForUser(ADA, requestAs(ADA))).toEqual({ teamId: OWNED, role: 'owner' })
  })

  test('follows the switch, with that team\'s own role', async () => {
    expect(await resolveMembershipForUser(ADA, requestAs(ADA, JOINED))).toEqual({ teamId: JOINED, role: 'member' })
  })

  test('ignores a switch to a team the user is not in', async () => {
    expect(await resolveMembershipForUser(ADA, requestAs(ADA, FOREIGN))).toEqual({ teamId: OWNED, role: 'owner' })
    expect(await membershipInTeam(ADA, FOREIGN)).toBeNull()
    expect(await membershipInTeam(ADA, JOINED)).toEqual({ teamId: JOINED, role: 'member' })
  })
})

describe('the team middleware', () => {
  test('checks a route against the team the user switched to', async () => {
    // Owner of OWNED, a member of JOINED: after switching, an owner-only route is refused.
    await expect(TeamMiddleware.handle(requestAs(ADA, OWNED, 'owner'))).resolves.toBeUndefined()
    await expect(TeamMiddleware.handle(requestAs(ADA, JOINED, 'owner'))).rejects.toMatchObject({ status: 403 })
    await expect(TeamMiddleware.handle(requestAs(ADA, JOINED, 'member'))).resolves.toBeUndefined()
  })

  test('refuses a user with no team', async () => {
    await expect(TeamMiddleware.handle(requestAs(99))).rejects.toMatchObject({ status: 403 })
  })
})

describe('SwitchTeamAction', () => {
  test('pins a team the user belongs to, and refuses one they do not', async () => {
    const { default: SwitchTeamAction } = await import('./SwitchTeamAction')
    const request = (id: number) => ({ ...requestAs(ADA), getParam: () => String(id), headers: new Headers(), url: 'http://localhost/api/teams/x/switch' }) as any

    const switched = await SwitchTeamAction.handle(request(JOINED)) as Response
    expect(switched.status).toBe(200)
    expect(await switched.json()).toMatchObject({ teamId: JOINED, role: 'member' })
    expect(switched.headers.get('set-cookie')).toContain(`${ACTIVE_TEAM_COOKIE}=${JOINED}`)

    const refused = await SwitchTeamAction.handle(request(FOREIGN)) as Response
    expect(refused.status).toBe(403)
    expect(refused.headers.get('set-cookie')).toBeNull()

    const anonymous = await SwitchTeamAction.handle({ getParam: () => String(JOINED), headers: new Headers(), url: 'http://localhost/' } as any) as Response
    expect(anonymous.status).toBe(401)
  })
})

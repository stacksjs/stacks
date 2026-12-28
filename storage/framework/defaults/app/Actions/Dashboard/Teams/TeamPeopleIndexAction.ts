import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { db, parseSqlDateTime, tableHasColumn } from '@stacksjs/database/runtime'
import { response } from '@stacksjs/router'
import { teamOperationalError } from '../../Teams/team-response'
import { invitationStatus, parsePositiveId, teamRecordTime } from './team-records'

export default new Action({
  name: 'Dashboard Team People Index',
  description: 'Returns one team with its active members and pending invitations.',
  method: 'GET',
  apiResponse: true,

  async handle(request: RequestInstance) {
    const teamId = parsePositiveId(request.getParam('id'))
    if (!teamId)
      return response.json({ message: 'Invalid team id.' }, 400)

    let team
    try {
      team = await db
        .selectFrom('teams')
        .where('id', '=', teamId)
        .select(['id', 'name'])
        .executeTakeFirst()
    }
    catch (error) {
      return teamOperationalError(error, 'Team could not be loaded.', 'TeamPeopleIndexAction.team')
    }
    if (!team)
      return response.json({ message: 'Team not found.' }, 404)

    // When each member last signed in (stacksjs/stacks#3606). The column comes
    // from `buddy migrate`; an app that has not migrated since upgrading still
    // lists its people, without it.
    let hasLastLogin = false
    try {
      hasLastLogin = await tableHasColumn('users', 'last_login_at')
    }
    catch {}

    try {
      const [members, invitations] = await Promise.all([
        db
          .selectFrom('team_members')
          .innerJoin('users', 'users.id', '=', 'team_members.user_id')
          .where('team_members.team_id', '=', teamId)
          .select([
            'team_members.id as id',
            'team_members.user_id as user_id',
            'team_members.role as role',
            'team_members.status as status',
            'team_members.created_at as created_at',
            'users.name as name',
            'users.email as email',
            ...(hasLastLogin ? ['users.last_login_at as last_login_at'] : []),
          ])
          .orderBy('users.name', 'asc')
          .limit(1000)
          .execute() as Promise<Array<{
            id: unknown
            user_id: unknown
            name?: unknown
            email?: unknown
            role?: unknown
            status?: unknown
            created_at?: unknown
            last_login_at?: unknown
          }>>,
        db
          .selectFrom('team_invitations')
          .where('team_id', '=', teamId)
          .where('status', '=', 'pending')
          .select([
            'id',
            'email',
            'role',
            'status',
            'delivery_status',
            'expires_at',
            'created_at',
          ])
          .orderBy('created_at', 'desc')
          .limit(500)
          .execute(),
      ])

      return {
        team: {
          id: Number(team.id),
          name: String(team.name),
        },
        members: members.map(member => ({
          id: Number(member.id),
          userId: Number(member.user_id),
          name: String(member.name || member.email || 'Team member'),
          email: String(member.email || ''),
          role: String(member.role || 'member'),
          status: String(member.status || 'active'),
          joinedAt: teamRecordTime(member.created_at),
          lastActiveAt: parseSqlDateTime(member.last_login_at)?.toISOString() ?? null,
        })),
        invitations: invitations.map(invitation => ({
          id: Number(invitation.id),
          email: String(invitation.email),
          role: String(invitation.role || 'member'),
          status: invitationStatus(invitation.status, invitation.expires_at),
          deliveryStatus: String(invitation.delivery_status || 'pending'),
          expiresAt: teamRecordTime(invitation.expires_at),
          createdAt: teamRecordTime(invitation.created_at),
        })),
      }
    }
    catch (error) {
      return teamOperationalError(error, 'Team members and invitations could not be loaded.', 'TeamPeopleIndexAction.people')
    }
  },
})

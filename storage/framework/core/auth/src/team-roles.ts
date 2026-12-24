import { config } from '@stacksjs/config'

/**
 * Team roles (stacksjs/stacks#3590). Config only, so a model can import it.
 *
 * The roles a team member may hold come from `config.auth.teams.roles`, in
 * priority order: the first is the highest. `owner` is always a role, and
 * always the highest, because last-owner protection and ownership transfer are
 * built on it. Without config the roles are the framework's four.
 */

export const DEFAULT_TEAM_ROLES: readonly string[] = ['owner', 'admin', 'member', 'viewer']

/** The role that owns a team. Not configurable: transfer and last-owner protection key off it. */
export const TEAM_OWNER_ROLE = 'owner'

/** What `config.auth.teams.seatLimit` answers for a team: a number of seats, or null for no limit. */
export type TeamSeatLimit = (teamId: number) => number | null | undefined | Promise<number | null | undefined>

/** `config.auth.teams`. */
export interface TeamsConfig {
  roles?: readonly string[]
  managers?: readonly string[]
  readOnly?: readonly string[]
  seatLimit?: TeamSeatLimit
}

/** The roles that manage a team's people when `config.auth.teams.managers` is not set. */
export const DEFAULT_TEAM_MANAGER_ROLES: readonly string[] = ['owner', 'admin']

/** `config.auth.teams`, or nothing set. */
export function teamsConfig(): TeamsConfig {
  return ((config.auth as { teams?: TeamsConfig } | undefined)?.teams) ?? {}
}

/** Every team role, highest priority first, `owner` leading. */
export function teamRoles(): string[] {
  const configured = teamsConfig().roles
  const roles = (configured && configured.length > 0 ? configured : DEFAULT_TEAM_ROLES)
    .map(role => String(role).trim().toLowerCase())
    .filter(Boolean)
  return [TEAM_OWNER_ROLE, ...new Set(roles.filter(role => role !== TEAM_OWNER_ROLE))]
}

/** The roles an invitation or a role change may grant: every role but `owner`, which only a transfer hands over. */
export function assignableTeamRoles(): string[] {
  return teamRoles().filter(role => role !== TEAM_OWNER_ROLE)
}

/** Whether `role` is one of the configured team roles. */
export function isTeamRole(role: unknown): role is string {
  return typeof role === 'string' && teamRoles().includes(role)
}

/** Each role's rank, 0 for `owner`: what `selectActiveTeam` sorts memberships by. */
export function teamRolePriority(): Record<string, number> {
  return Object.fromEntries(teamRoles().map((role, index) => [role, index]))
}


/**
 * The roles that manage a team's people: invite, resend and revoke
 * invitations, change a member's role and remove a member. `owner` always
 * does; a configured name that is not a team role is ignored.
 */
export function teamManagerRoles(): string[] {
  const configured = teamsConfig().managers ?? DEFAULT_TEAM_MANAGER_ROLES
  const roles = teamRoles()
  return [TEAM_OWNER_ROLE, ...new Set(configured.map(role => String(role).trim().toLowerCase()).filter(role => role !== TEAM_OWNER_ROLE && roles.includes(role)))]
}

/**
 * The roles that may look but not change anything through routes behind the
 * `team` middleware (`config.auth.teams.readOnly`). None unless configured:
 * `viewer` is a name, and an app that has let viewers write keeps doing so
 * until it says otherwise. `owner` is never read-only, and a configured name
 * that is not a team role is ignored.
 */
export function readOnlyTeamRoles(): string[] {
  const roles = teamRoles()
  return [...new Set((teamsConfig().readOnly ?? []).map(role => String(role).trim().toLowerCase()))]
    .filter(role => role !== TEAM_OWNER_ROLE && roles.includes(role))
}

/** Whether a member holding `role` may only read. */
export function isReadOnlyTeamRole(role: unknown): boolean {
  return typeof role === 'string' && readOnlyTeamRoles().includes(role.trim().toLowerCase())
}

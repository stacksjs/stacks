import type { StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, NumberValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { teamRoles } from '@stacksjs/auth/team-roles'
import { schema } from '@stacksjs/validation/runtime'

/**
 * A user's membership in one team.
 *
 * The auth package already resolves active-team context from this table.
 * Keeping the pivot as a model gives applications a typed, model-driven
 * schema and an authenticated REST surface instead of relying on an
 * undocumented table that may not exist.
 */
const definition = {
  name: 'TeamMember',
  table: 'team_members',
  primaryKey: 'id',
  autoIncrement: true,

  indexes: [
    {
      name: 'team_members_team_user_unique',
      columns: ['team_id', 'user_id'],
      unique: true,
    },
    {
      name: 'team_members_user_status_index',
      columns: ['user_id', 'status'],
    },
  ],

  belongsTo: ['Team', 'User'],

  traits: {
    gdpr: { erasure: 'delete', basis: 'contract', purpose: 'Team membership' },
    useUuid: true,
    useTimestamps: true,
    useSeeder: { count: 0 },
    useSearch: {
      displayable: ['id', 'teamId', 'userId', 'role', 'status', 'createdAt'],
      searchable: [],
      sortable: ['role', 'status', 'createdAt', 'updatedAt'],
      filterable: ['teamId', 'userId', 'role', 'status'],
    },
    useApi: {
      // Read-only. Ownership scopes rows to the caller's team, not to what
      // their role allows, so generated writes let any member - a viewer -
      // make themselves owner, add an outsider or remove the owner. Changes go
      // through `/api/teams/{id}/members/...`, which checks the requester
      // manages the team (`Actions/Teams/team-access.ts`).
      uri: 'team-members',
      routes: ['index', 'show'],
      middleware: ['auth', 'team'],
    },
  },

  attributes: {
    teamId: {
      required: true,
      fillable: true,
      validation: {
        rule: schema.number().required() as NumberValidatorType,
      },
    },

    userId: {
      required: true,
      fillable: true,
      validation: {
        rule: schema.number().required() as NumberValidatorType,
      },
    },

    role: {
      required: true,
      fillable: true,
      default: 'member',
      validation: {
        // `config.auth.teams.roles`, read when a value is checked rather than
        // when the model loads, so an app's own roles apply (stacksjs/stacks#3590).
        rule: schema.enum(() => teamRoles()) as InferredEnumValidator<string>,
      },
    },

    status: {
      required: true,
      fillable: true,
      default: 'active',
      validation: {
        rule: schema.enum(['active', 'suspended']) as InferredEnumValidator<'active' | 'suspended'>,
      },
    },
  },

  dashboard: {
    // Operators manage memberships here; the generated API, which a team's own
    // members call, is read-only (see useApi above).
    writes: ['store', 'update', 'destroy'],
    columns: ['user', 'team', 'role', 'status', 'createdAt'],
    enabled: false,
  },
} as const

const TeamMemberModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default TeamMemberModel

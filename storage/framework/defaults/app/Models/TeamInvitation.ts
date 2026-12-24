import type { StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, NumberValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { assignableTeamRoles } from '@stacksjs/auth/team-roles'
import { schema } from '@stacksjs/validation/runtime'

/**
 * A single-use invitation to join a team.
 *
 * The raw bearer token is only returned by the dedicated invite action and
 * sent to the recipient. This model stores its SHA-256 digest so generated
 * API responses and database reads cannot leak a usable invitation.
 */
const definition = {
  name: 'TeamInvitation',
  table: 'team_invitations',
  primaryKey: 'id',
  autoIncrement: true,

  indexes: [
    {
      name: 'team_invitations_token_hash_unique',
      columns: ['token_hash'],
      unique: true,
    },
    {
      name: 'team_invitations_pending_key_unique',
      columns: ['pending_key'],
      unique: true,
    },
    {
      name: 'team_invitations_team_email_status_index',
      columns: ['team_id', 'email', 'status'],
    },
  ],

  belongsTo: ['Team'],

  traits: {
    gdpr: { subject: { email: 'email' }, erasure: 'delete', basis: 'contract', purpose: 'Team invitations' },
    useUuid: true,
    useTimestamps: true,
    useSeeder: { count: 0 },
    useSearch: {
      displayable: ['id', 'teamId', 'email', 'role', 'status', 'deliveryStatus', 'expiresAt', 'createdAt'],
      searchable: ['email'],
      sortable: ['email', 'role', 'status', 'expiresAt', 'createdAt', 'updatedAt'],
      filterable: ['teamId', 'role', 'status', 'deliveryStatus'],
    },
    useApi: {
      // Read-only, as TeamMember's: revoking goes through
      // `DELETE /api/teams/{id}/invitations/{invitationId}`, for the team's managers.
      uri: 'team-invitations',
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

    email: {
      personal: true,
      required: true,
      fillable: true,
      validation: {
        rule: schema.string().email().required().max(320) as StringValidatorType,
      },
    },

    role: {
      required: true,
      fillable: true,
      default: 'member',
      validation: {
        // Any configured team role but owner, which only a transfer hands over.
        rule: schema.enum(() => assignableTeamRoles()) as InferredEnumValidator<string>,
      },
    },

    tokenHash: {
      required: true,
      hidden: true,
      validation: {
        rule: schema.string().required().max(64) as StringValidatorType,
      },
    },

    pendingKey: {
      required: false,
      hidden: true,
      validation: {
        rule: schema.string().max(384) as StringValidatorType,
      },
    },

    invitedByUserId: {
      required: false,
      validation: {
        rule: schema.number() as NumberValidatorType,
      },
    },

    acceptedByUserId: {
      required: false,
      validation: {
        rule: schema.number() as NumberValidatorType,
      },
    },

    status: {
      required: true,
      fillable: true,
      default: 'pending',
      validation: {
        rule: schema.enum(['pending', 'accepted', 'revoked', 'expired']) as InferredEnumValidator<'pending' | 'accepted' | 'revoked' | 'expired'>,
      },
    },

    deliveryStatus: {
      required: true,
      default: 'pending',
      validation: {
        rule: schema.enum(['pending', 'sent', 'failed']) as InferredEnumValidator<'pending' | 'sent' | 'failed'>,
      },
    },

    deliveryError: {
      required: false,
      hidden: true,
      validation: {
        rule: schema.string().max(2000) as StringValidatorType,
      },
    },

    expiresAt: {
      required: true,
      validation: {
        rule: schema.timestamp().required() as TimestampValidatorType,
      },
    },

    deliveredAt: {
      required: false,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
    },

    acceptedAt: {
      required: false,
      validation: {
        rule: schema.timestamp() as TimestampValidatorType,
      },
    },
  },

  dashboard: {
    // Operators manage invitations here; the generated API, which a team's own
    // members call, is read-only (see useApi above).
    writes: ['destroy'],
    columns: ['email', 'team', 'role', 'status', 'deliveryStatus', 'expiresAt'],
    enabled: false,
  },
} as const

const TeamInvitationModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default TeamInvitationModel

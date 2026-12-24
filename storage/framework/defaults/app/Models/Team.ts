import type { Faker, ModelOwnership, StacksModelStatic } from '@stacksjs/orm'
import type { NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel, teamMembershipOwnership } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'Team',
  table: 'teams',
  primaryKey: 'id',
  autoIncrement: true,

  // The owner column is the primary key: a caller may write the team they are
  // actually a member of, resolved by the same auth path every other
  // team-scoped model uses (stacksjs/stacks#2375).
  ownership: teamMembershipOwnership() as ModelOwnership,

  traits: {
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'name', 'description', 'memberCount', 'createdAt'],
      searchable: ['name', 'description'],
      sortable: ['name', 'createdAt', 'updatedAt', 'memberCount'],
      filterable: ['status'],
    },

    useSeeder: {
      count: 5,
    },

    useApi: {
      // Read-only: membership scoping cannot tell a viewer from an owner, so
      // a generated update or destroy let any member rename or delete the team,
      // and a generated store made a team nobody owned.
      uri: 'teams',
      routes: ['index', 'show'],
      middleware: ['auth'],
    },
  },

  hasMany: ['TeamMember', 'TeamInvitation'],

  attributes: {
    name: {
      order: 1,
      fillable: true,
      validation: {
        rule: schema.string().required().min(2).max(100) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.company.name(),
    },

    description: {
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().max(500) as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.company.catchPhrase(),
    },

    memberCount: {
      order: 3,
      fillable: false,
      default: 0,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
      },
    },

    status: {
      order: 4,
      fillable: true,
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['active', 'inactive']),
    },
  },

  dashboard: {
    // Operators manage teams here; the generated API, which a team's own
    // members call, is read-only (see useApi above).
    writes: ['store', 'update', 'destroy'],
    columns: ['name', 'memberCount', 'status', 'createdAt'],
    // The row of numbers above the list: teams, active ones, members.
    regions: { listTop: 'DataStatCards' },
    // A count of members is called what it counts.
    fields: {
      memberCount: { label: 'Members' },
      description: { input: 'longtext' },
    },
    highlight: true,
  },
} as const

const TeamModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default TeamModel

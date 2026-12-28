---
title: Team Management
description: "The Team Management module provides comprehensive multi-tenant team functionality for SaaS applications. This guide covers creating teams, managing members..."
---
# Team Management

The Team Management module provides comprehensive multi-tenant team functionality for SaaS applications. This guide covers creating teams, managing members, sending invitations, and configuring roles and permissions.

## Getting Started

Import the team functionality from the ORM package:

```ts
import { Team, User } from '@stacksjs/orm'
```

## Creating Teams

### Create a New Team

```ts
const team = await Team.create({
  name: 'Acme Corporation',
  company_name: 'Acme Corp',
  email: 'team@acme.com',
  billing_email: 'billing@acme.com',
  status: 'active',
  description: 'Main development team',
  path: 'acme-corp',
  is_personal: false,
})
```

### Create a Personal Team

Give every new user a team of their own by turning on personal teams in `config/auth.ts`:

```ts
registration: {
  personalTeams: true,
},
```

Registration then creates a team named after the user ("Ada's Team") with them as its `owner`, in the same transaction as the user, so a newly registered user passes the `team` middleware on their first request.

## Team Members

### Adding Members to a Team

```ts
// Add a user to a team with a specific role
await TeamMember.create({
  team_id: team.id,
  user_id: user.id,
  role: 'member',
  joined_at: new Date().toISOString(),
})
```

### Fetching Team Members

```ts
// Get all members of a team
const members = await TeamMember
  .where('team_id', '=', team.id)
  .get()

// Get members with user details
const membersWithDetails = await TeamMember
  .with(['user'])
  .where('team_id', '=', team.id)
  .get()
```

### Removing Team Members

```ts
await TeamMember
  .where('team_id', '=', team.id)
  .where('user_id', '=', userId)
  .delete()
```

## Team Invitations

### Sending Invitations

```ts
import { TeamInvitation } from '@stacksjs/orm'
import { randomUUIDv7 } from 'bun'

// Create an invitation
const invitation = await TeamInvitation.create({
  team_id: team.id,
  email: 'newmember@example.com',
  role: 'member',
  token: randomUUIDv7(),
  expires_at: new Date(Date.now() + 7 _ 24 _ 60 _ 60 _ 1000).toISOString(), // 7 days
})

// Send invitation email
await sendInvitationEmail(invitation)
```

### Accepting Invitations

```ts
async function acceptInvitation(token: string, user: UserModel) {
  const invitation = await TeamInvitation
    .where('token', '=', token)
    .where('expires_at', '>', new Date().toISOString())
    .first()

  if (!invitation) {
    throw new Error('Invalid or expired invitation')
  }

  // Add user to team
  await TeamMember.create({
    team_id: invitation.team_id,
    user_id: user.id,
    role: invitation.role,
    joined_at: new Date().toISOString(),
  })

  // Delete the invitation
  await invitation.delete()

  return invitation
}
```

### Revoking Invitations

```ts
await TeamInvitation
  .where('id', '=', invitationId)
  .delete()
```

## Roles and Permissions

### Available Roles

Define your roles in the configuration:

```ts
// config/team.ts
export default {
  roles: {
    owner: {
      name: 'Owner',
      permissions: ['_'], // All permissions
    },
    admin: {
      name: 'Administrator',
      permissions: [
        'team:manage',
        'members:invite',
        'members:remove',
        'billing:view',
        'billing:manage',
      ],
    },
    member: {
      name: 'Member',
      permissions: [
        'team:view',
        'projects:create',
        'projects:edit',
      ],
    },
    viewer: {
      name: 'Viewer',
      permissions: [
        'team:view',
        'projects:view',
      ],
    },
  },
}
```

### Checking Permissions

```ts
async function hasPermission(
  user: UserModel,
  team: TeamModel,
  permission: string
): Promise<boolean> {
  const member = await TeamMember
    .where('team_id', '=', team.id)
    .where('user_id', '=', user.id)
    .first()

  if (!member) return false

  const roleConfig = config.team.roles[member.role]

  if (!roleConfig) return false

  // Check for wildcard permission
  if (roleConfig.permissions.includes('_')) return true

  return roleConfig.permissions.includes(permission)
}
```

### Middleware for Permission Checks

Middleware is a `Middleware` instance with a `handle(request)`. There is no
`next` to call - returning nothing continues the request, and throwing an
`HttpError` stops it:

```ts
// app/Middleware/TeamPermission.ts
import { HttpError } from '@stacksjs/error-handling'
import { Middleware } from '@stacksjs/router'

export default new Middleware({
  name: 'teamPermission',
  priority: 2, // after auth, which is what resolves request.user

  async handle(request) {
    // The part after the colon: .middleware('teamPermission:members.invite')
    const permission = request._middlewareParams?.teamPermission

    const team = await Team.find(request.params.teamId)
    if (!team)
      throw new HttpError(404, 'Team not found')

    if (!await hasPermission(request.user, team, permission))
      throw new HttpError(403, 'Forbidden')
  },
})
```

Register it in `app/Middleware.ts`, then attach it by name:

```ts
route.post('/teams/:teamId/members', 'Actions/Team/InviteAction')
  .middleware('auth')
  .middleware('teamPermission:members.invite')
```

## Updating Team Roles

```ts
async function updateMemberRole(
  teamId: number,
  userId: number,
  newRole: string
) {
  await TeamMember
    .where('team_id', '=', teamId)
    .where('user_id', '=', userId)
    .update({ role: newRole })
}
```

## Team Settings

### Updating Team Information

```ts
const team = await Team.find(teamId)

if (team) {
  await team.update({
    name: 'New Team Name',
    description: 'Updated description',
    billing_email: 'new-billing@example.com',
  })
}
```

### Team Status Management

```ts
// Deactivate a team
await team.update({ status: 'inactive' })

// Reactivate a team
await team.update({ status: 'active' })

// Suspend a team
await team.update({ status: 'suspended' })
```

## API Endpoints

The Team Management module provides RESTful API endpoints:

```
GET    /api/teams                    # List user's teams
POST   /api/teams                    # Create a new team
GET    /api/teams/{id}               # Get team details
PATCH  /api/teams/{id}               # Update team
DELETE /api/teams/{id}               # Delete team

GET    /api/teams/{id}/members       # List team members
POST   /api/teams/{id}/members       # Add team member
DELETE /api/teams/{id}/members/{userId} # Remove team member
PATCH  /api/teams/{id}/members/{userId} # Update member role

POST   /api/teams/{id}/invitations   # Send invitation
GET    /api/teams/{id}/invitations   # List pending invitations
DELETE /api/teams/{id}/invitations/{inviteId} # Revoke invitation
POST   /api/invitations/{token}/accept # Accept invitation
```

### Example API Usage

```ts
// List user's teams
const response = await fetch('/api/me/teams', {
  headers: {
    'Authorization': `Bearer ${token}`,
  },
})
const teams = await response.json()

// Create a new team (assigns caller as active owner and pins active_team unless switch: false)
const response = await fetch('/api/teams', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${token}`,
  },
  body: JSON.stringify({
    name: 'New Team',
    description: 'Shared workspace',
  }),
})
const newTeam = await response.json()

// Invite a member
const response = await fetch(`/api/teams/${teamId}/invitations`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${token}`,
  },
  body: JSON.stringify({
    email: 'newmember@example.com',
    role: 'member',
  }),
})
```

## Switching Teams

For applications where users can belong to multiple teams, post to the default switch route:

```ts
await fetch(`/api/teams/${teamId}/switch`, { method: 'POST' })
```

`SwitchTeamAction` checks that the user is an active member of the team and pins it in the `active_team` cookie. A team the user is not in is refused with a 403. The cookie carries no privilege: every request re-checks membership, so the `team` middleware, `resolveAuthenticatedTeamId()` in team-scoped actions and `resolveTeamContext()` on dashboard pages all follow the switch and always agree on the current team.

## Error Handling

The Team Management module includes built-in error handling:

- Attempting to add a user who is already a team member throws an error
- Invalid invitation tokens return appropriate error messages
- Permission checks fail gracefully with clear error responses
- Role updates validate against available roles

```ts
try {
  await TeamMember.create({
    team_id: team.id,
    user_id: user.id,
    role: 'member',
  })
} catch (error) {
  if (error.message.includes('duplicate')) {
    console.error('User is already a team member')
  }
  throw error
}
```

This documentation covers the essential team management functionality. Each function is type-safe and designed for seamless integration with your Stacks application.

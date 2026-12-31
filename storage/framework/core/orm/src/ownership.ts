/**
 * Ready-made `ownership` resolvers for the shapes that recur across the
 * framework's own models (stacksjs/stacks#2375).
 *
 * `security.api.rowScoping` defaults to `'deny'`, so a model that says nothing
 * about who owns a row gets no generated `store` / `update` / `destroy`. Most
 * models do not need this file at all - a `team_id` or `user_id` column is
 * detected automatically - but ownership held one hop away is not derivable,
 * and writing the same resolver into a dozen models is how they drift apart.
 *
 * Every resolver here takes the owner identity from the AUTHENTICATED USER and
 * never from the request body or query string. That is the property that makes
 * scoping worth anything: a caller must not be able to widen their own scope by
 * POSTing somebody else's id.
 */

import type { RegisteredModelOwnershipConfig } from './model-registry'
import { teamOwnershipField, userOwnershipField } from './auto-crud'
import { loadOptionalPackage } from './utils/optional-import'

export interface OwnershipUser {
  id?: number | string | null
}

export interface OwnershipRequest {
  headers?: { get?: (name: string) => string | null } | null
}

interface OwnershipQueryModel {
  definition?: OwnershipModelLike
  where: (column: string, value: unknown) => {
    first: () => Promise<{ id?: number | null } | null | undefined>
    get: () => Promise<Array<{ id?: number | null }>>
  }
  whereIn?: (column: string, values: unknown[]) => {
    get: () => Promise<Array<{ id?: number | null }>>
  }
}

export interface OwnershipModelLike {
  ownership?: ModelOwnership | RegisteredModelOwnershipConfig | false
  attributes?: Record<string, unknown>
  belongsTo?: unknown[]
}

/** Row-ownership resolver shape returned by the built-in ownership helpers. */
export interface ModelOwnership {
  readonly field: string
  resolve(user: OwnershipUser | null | undefined, req?: OwnershipRequest | null): Promise<number | number[] | null> | number | number[] | null
  bypass?: (user: OwnershipUser | null | undefined, req?: OwnershipRequest | null) => boolean
}

export function effectiveOwnershipConfig(model: OwnershipModelLike | null | undefined): ModelOwnership | RegisteredModelOwnershipConfig | null {
  // `ownership: false` is a declaration, not an absence: the model is saying it
  // has no per-row owner. It resolves to the same un-scoped behaviour as saying
  // nothing, and `ownershipDeclaredUnscoped` is what tells the two apart.
  if (model?.ownership === false) return null
  if (model?.ownership) return model.ownership

  const teamCol = teamOwnershipField(model)
  if (teamCol) {
    return {
      field: teamCol,
      resolve: async (_user: OwnershipUser | null | undefined, req?: OwnershipRequest | null) => {
        const { resolveAuthenticatedTeamId } = await loadOptionalPackage<typeof import('@stacksjs/auth')>('@stacksjs/auth')
        return resolveAuthenticatedTeamId(teamAuthRequest(req))
      },
    }
  }

  // Per-user ownership, on the same terms as the team rule above: the value
  // comes from the request's real credential, never from a client-supplied
  // field, so a caller cannot widen their scope by POSTing someone else's id.
  const userCol = userOwnershipField(model)
  if (userCol) {
    return {
      field: userCol,
      resolve: async (user: OwnershipUser | null | undefined) => {
        const id = user?.id
        return typeof id === 'number' ? id : (id != null && Number.isFinite(Number(id)) ? Number(id) : null)
      },
    }
  }

  return null
}

/**
 * Adapt a raw request to the `{ bearerToken, cookies }` shape @stacksjs/auth's
 * team resolver expects.
 *
 * The auto-CRUD paths read the Authorization header directly rather than
 * relying on `req.bearerToken()` being wired, so the credential is surfaced
 * from the header and the cookie header is parsed for the session cookie.
 */
export function teamAuthRequest(req: OwnershipRequest | null | undefined): { bearerToken: () => string | null, cookies: { get: (name: string) => string | null } } {
  const header = req?.headers?.get?.('authorization') ?? null
  const token = header && /^Bearer\s+/i.test(header) ? header.replace(/^Bearer\s+/i, '').trim() : null
  const cookieHeader = req?.headers?.get?.('cookie') || ''

  return {
    bearerToken: () => token,
    cookies: {
      get: (name: string) => {
        for (const part of cookieHeader.split(';')) {
          const eq = part.indexOf('=')
          if (eq === -1)
            continue

          if (part.slice(0, eq).trim() === name) {
            const raw = part.slice(eq + 1).trim()

            try {
              return decodeURIComponent(raw)
            }
            catch {
              return raw
            }
          }
        }

        return null
      },
    },
  }
}

/**
 * Rows owned by the caller's customer record.
 *
 * The commerce models hang off `Customer`, not `User` - an order belongs to a
 * customer, and a customer belongs to a user - so the owner value is one hop
 * away and has to be looked up. Returns `null` for a user with no customer
 * record, which `ownsRow` treats as owning nothing rather than as owning
 * everything.
 */
export function customerOwnership(field = 'customer_id'): {
  field: string
  resolve: (user: OwnershipUser | null | undefined) => Promise<number | null>
} {
  return {
    field,
    resolve: async (user: OwnershipUser | null | undefined) => {
      const userId = user?.id
      if (userId == null)
        return null

      try {
        const { Customer } = await import('@stacksjs/orm')
        const customer = await (Customer as unknown as OwnershipQueryModel).where('user_id', userId).first()
        return customer?.id ?? null
      }
      catch {
        // A model-less or unmigrated Customer table must not hand out access.
        return null
      }
    },
  }
}

/**
 * Rows the caller owns directly, keyed by the user's own id.
 *
 * For `User` itself, where the owner column IS the primary key: a caller may
 * write their own row and no other. Without this, `User` is the worst case the
 * issue describes - an authenticated caller able to `PATCH /api/users/{any}`.
 */
export function selfOwnership(field = 'id'): {
  field: string
  resolve: (user: OwnershipUser | null | undefined) => Promise<number | null>
} {
  return {
    field,
    resolve: async (user: OwnershipUser | null | undefined) => {
      const id = user?.id
      return typeof id === 'number' ? id : (id != null && Number.isFinite(Number(id)) ? Number(id) : null)
    },
  }
}

/**
 * Rows owned through the caller's team, two hops away, via `Site`.
 *
 * A page belongs to a site and a site belongs to a team, so there is no single
 * owner id to compare against - the answer is the SET of site ids the caller's
 * team owns. `ownsRow` accepts an array for exactly this case, and a caller
 * whose team owns no sites gets an empty set, which owns nothing.
 */
export function siteOwnership(field = 'site_id'): {
  field: string
  resolve: (user: OwnershipUser | null | undefined, req?: OwnershipRequest | null) => Promise<number[]>
} {
  return {
    field,
    resolve: async (_user: OwnershipUser | null | undefined, req?: OwnershipRequest | null) => {
      try {
        const [{ resolveAuthenticatedTeamId }, { Site }] = await Promise.all([
          loadOptionalPackage<typeof import('@stacksjs/auth')>('@stacksjs/auth'),
          import('@stacksjs/orm'),
        ])

        const teamId = await resolveAuthenticatedTeamId(teamAuthRequest(req))
        if (teamId == null)
          return []

        const sites = await (Site as unknown as OwnershipQueryModel).where('team_id', teamId).get()
        return (sites ?? []).map(site => site.id).filter((id): id is number => typeof id === 'number')
      }
      catch {
        // Owning nothing is the safe answer; owning everything is not.
        return []
      }
    },
  }
}

/**
 * The team row the caller is actually a member of.
 *
 * `Team`'s owner column is its own primary key, and membership is what the
 * auth layer already resolves for every other team-scoped model - so this
 * reuses that answer rather than inventing a second notion of which team a
 * caller belongs to.
 */
export function teamMembershipOwnership(field = 'id'): {
  field: string
  resolve: (user: OwnershipUser | null | undefined, req?: OwnershipRequest | null) => Promise<number | null>
} {
  return {
    field,
    resolve: async (_user: OwnershipUser | null | undefined, req?: OwnershipRequest | null) => {
      try {
        const { resolveAuthenticatedTeamId } = await loadOptionalPackage<typeof import('@stacksjs/auth')>('@stacksjs/auth')
        return await resolveAuthenticatedTeamId(teamAuthRequest(req))
      }
      catch {
        return null
      }
    },
  }
}

export function parentOwnership(parentModel: string, field: string): {
  field: string
  resolve: (user: OwnershipUser | null | undefined, req?: OwnershipRequest | null) => Promise<number[]>
} {
  return {
    field,
    resolve: async (user: OwnershipUser | null | undefined, req?: OwnershipRequest | null) => {
      try {
        const orm = await import('@stacksjs/orm') as unknown as Record<string, unknown> & { models?: Record<string, OwnershipModelLike> }
        const parentEntry = orm[parentModel] as OwnershipQueryModel | undefined
        const parent = orm.models?.[parentModel] ?? parentEntry?.definition ?? null
        const parentConfig = effectiveOwnershipConfig(parent)

        // An unscoped parent owns nothing in particular, so neither does the
        // child. Returning [] denies rather than allowing everything.
        if (!parentConfig?.field || typeof parentConfig.resolve !== 'function')
          return []

        const ownerValue = await parentConfig.resolve(user, req)
        if (ownerValue == null || (Array.isArray(ownerValue) && ownerValue.length === 0))
          return []

        const Parent = parentEntry
        if (!Parent)
          return []

        const rows = Array.isArray(ownerValue) && typeof Parent.whereIn === 'function'
          ? await Parent.whereIn(parentConfig.field, ownerValue).get()
          : await Parent.where(parentConfig.field, ownerValue).get()

        return (rows ?? []).map(row => row.id).filter((id): id is number => typeof id === 'number')
      }
      catch {
        // Owning nothing is the safe answer; owning everything is not.
        return []
      }
    },
  }
}

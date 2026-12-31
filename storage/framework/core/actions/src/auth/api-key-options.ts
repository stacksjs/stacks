/**
 * Arguments of `buddy make:api-key` and `buddy api-key:revoke`, parsed apart
 * from the actions so the rules (a publishable key needs origins, an owner is
 * `Type:id`, an expiry is a date or a number of days) are testable without a
 * database.
 */
export interface MakeApiKeyArgs {
  owner: { type: string, id: string }
  name: string
  kind: 'publishable' | 'secret'
  scopes: string[]
  allowedOrigins: string[]
  allowedIps: string[]
  expiresAt: Date | null
}

function option(args: readonly string[], name: string, short?: string): string | undefined {
  const names = [`--${name}`, ...(short ? [`-${short}`] : [])]

  for (let index = 0; index < args.length; index++) {
    const argument = args[index]!

    for (const candidate of names) {
      if (argument.startsWith(`${candidate}=`))
        return argument.slice(candidate.length + 1)

      if (argument === candidate) {
        const value = args[index + 1]
        return value && !value.startsWith('-') ? value : undefined
      }
    }
  }

  return undefined
}

function list(value: string | undefined): string[] {
  return value?.split(',').map(item => item.trim()).filter(Boolean) ?? []
}

/** `--expires 30` is thirty days from `now`; `--expires 2027-01-01` is that date. */
function expiry(value: string | undefined, now: Date): Date | null {
  if (!value)
    return null

  if (/^\d+$/.test(value)) {
    const days = Number(value)
    if (days <= 0)
      throw new Error(`--expires ${value} must be at least 1 day in the future.`)

    const date = new Date(now.getTime() + days * 86_400_000)
    if (Number.isNaN(date.getTime()))
      throw new Error(`--expires ${value} is too far in the future.`)

    return date
  }

  const date = new Date(value)
  if (Number.isNaN(date.getTime()))
    throw new Error(`--expires takes a number of days or a date, not "${value}".`)
  if (date.getTime() <= now.getTime())
    throw new Error(`--expires ${value} is already in the past.`)

  return date
}

export function parseMakeApiKeyArgs(args: readonly string[], now: Date = new Date()): MakeApiKeyArgs {
  const owner = option(args, 'owner', 'o')
  const match = owner?.match(/^([A-Za-z][\w-]*):(\S+)$/)
  if (!match)
    throw new Error('--owner names what the key belongs to as Type:id, e.g. --owner Team:7.')

  const name = option(args, 'name', 'n')?.trim()
  if (!name)
    throw new Error('--name is required, so the key can be told apart from its owner\'s others.')

  const kind = option(args, 'kind', 'k') ?? 'secret'
  if (kind !== 'secret' && kind !== 'publishable')
    throw new Error(`--kind is secret or publishable, not "${kind}".`)

  const allowedOrigins = list(option(args, 'origins'))
  if (kind === 'publishable' && !allowedOrigins.length)
    throw new Error('A publishable key is used from browsers, so it needs --origins (comma-separated).')

  return {
    owner: { type: match[1]!, id: match[2]! },
    name,
    kind,
    scopes: list(option(args, 'scopes', 's') ?? '*'),
    allowedOrigins,
    allowedIps: list(option(args, 'ips')),
    expiresAt: expiry(option(args, 'expires', 'e'), now),
  }
}

/** The id of the key to revoke: the positional argument or `--id`. */
export function parseRevokeApiKeyArgs(args: readonly string[]): number {
  const raw = option(args, 'id') ?? args.find(argument => /^\d+$/.test(argument))
  const id = Number(raw)
  if (!raw || !Number.isSafeInteger(id) || id <= 0)
    throw new Error('Name the key to revoke by its numeric id: buddy api-key:revoke 12.')

  return id
}

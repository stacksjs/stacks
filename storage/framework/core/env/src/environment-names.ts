import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import { normalizeEnvironmentName } from './integrations'

/** The environments people write two ways, long name first. */
const SPELLINGS = [['production', 'prod'], ['staging', 'stage'], ['development', 'dev']] as const

/** The other way to write an environment's name, for the three that have one. */
export function otherEnvironmentSpelling(name: string): string | undefined {
  for (const [long, short] of SPELLINGS) {
    if (name === long)
      return short
    if (name === short)
      return long
  }

  return undefined
}

/**
 * The name a deploy to `requested` goes by, whichever way it was typed.
 *
 * Servers and stacks are named after the environment. `prod` and `dev` have
 * always been deployed under their long names, and `stage` under its own, so a
 * project that declares `stage` keeps it: reading it as `staging` would leave
 * its server behind and create another.
 */
export function declaredEnvironmentName(requested: string, declared: readonly string[] = []): string {
  const long = normalizeEnvironmentName(requested) ?? requested
  if (long !== 'staging')
    return long

  const typed = requested.trim().toLowerCase()
  return [typed, otherEnvironmentSpelling(typed)].find(name => name !== undefined && declared.includes(name)) ?? long
}

/**
 * A deployment config with `prod` and `dev` under the names they are deployed
 * as. Declared both ways, the two are one environment and the long one's
 * settings win.
 */
export function withDeployedEnvironmentNames<T>(config: T): T {
  const environments = (config as { environments?: Record<string, unknown> } | null | undefined)?.environments
  if (!environments || !('prod' in environments || 'dev' in environments))
    return config

  const { prod, dev, ...rest } = environments
  const merged = (short: unknown, long: unknown, type: string): Record<string, unknown> =>
    ({ ...(short as object), ...(long as object), type })
  return {
    ...config,
    environments: {
      ...rest,
      ...(prod === undefined ? {} : { production: merged(prod, rest.production, 'production') }),
      ...(dev === undefined ? {} : { development: merged(dev, rest.development, 'development') }),
    },
  }
}

/**
 * The env file of an environment: its own, or the one under the other
 * spelling when only that exists. With neither there yet, its own name.
 */
export function environmentFileName(environment: string, directory: string = process.cwd()): string {
  const other = otherEnvironmentSpelling(environment)
  return other && !existsSync(resolve(directory, `.env.${environment}`)) && existsSync(resolve(directory, `.env.${other}`))
    ? `.env.${other}`
    : `.env.${environment}`
}

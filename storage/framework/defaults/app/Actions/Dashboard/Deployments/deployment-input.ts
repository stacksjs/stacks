import type { ReadableRecord } from '@stacksjs/orm'

export interface DeploymentCommandInput {
  environment?: unknown
  env?: unknown
  domain?: unknown
}

/** The shared shape, kept under this name for the helpers below. */
export type DeploymentRecordLike = ReadableRecord

export function booleanValue(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true' || value === 'on'
}

export function deploymentDryRun(...flags: unknown[]): boolean {
  return flags.some((flag) => {
    const value = typeof flag === 'string' ? flag.trim().toLowerCase() : flag
    if (value === undefined || value === false || value === 0 || value === '0' || value === 'false' || value === 'off')
      return false
    if (booleanValue(value))
      return true

    throw new Error('The dry run flag must be a boolean.')
  })
}

function normalizeEnvironment(value: unknown): string {
  const environment = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(environment))
    throw new Error('Environment must contain only letters, numbers, underscores, and hyphens.')

  return environment === 'prod' ? 'production' : environment === 'dev' ? 'development' : environment
}

export function deploymentEnvironment(input: DeploymentCommandInput): string {
  const environment = input.environment === undefined ? undefined : normalizeEnvironment(input.environment)
  const env = input.env === undefined ? undefined : normalizeEnvironment(input.env)
  if (environment && env && environment !== env)
    throw new Error('Environment and env conflict.')

  return environment ?? env ?? 'production'
}

export function deploymentCommandArgs(input: DeploymentCommandInput): string[] {
  const environment = deploymentEnvironment(input)

  const args = ['deploy', '--env', environment, '--no-interaction', '--yes']
  if (input.domain !== undefined && typeof input.domain !== 'string')
    throw new Error('Domain must be a valid DNS name.')

  const domain = input.domain?.trim().toLowerCase()

  if (domain) {
    if (domain.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain))
      throw new Error('Domain must be a valid DNS name.')

    args.push('--domain', domain)
  }

  return args
}

export function deploymentPreviewCommandArgs(input: DeploymentCommandInput): string[] {
  const args = deploymentCommandArgs(input)
  return [...args.filter(arg => arg !== '--no-interaction' && arg !== '--yes'), '--dry-run', '--json', '--no-interaction']
}

export function averageRecordedDuration(records: DeploymentRecordLike[]): number | null {
  const durations = records
    .map(record => record.get('duration'))
    .filter(duration => typeof duration === 'number' || (typeof duration === 'string' && duration.trim() !== ''))
    .map(duration => Number(duration))
    .filter(duration => Number.isFinite(duration) && duration >= 0)

  return durations.length > 0
    ? durations.reduce((sum, duration) => sum + duration, 0) / durations.length
    : null
}

export function tailLines(content: string, limit = 250): string {
  if (limit <= 0)
    return ''

  const lines = content.split(/\r?\n/)
  return lines.slice(content.endsWith('\n') ? -limit - 1 : -limit).join('\n')
}

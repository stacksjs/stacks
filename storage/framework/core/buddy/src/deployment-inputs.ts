import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

/** An explicitly selected runtime file never falls back to the default environment. */
export function explicitDeploymentEnvFile(root: string, file?: string): string | undefined {
  if (file === undefined) return undefined
  if (!file.trim() || /[\r\n\0]/.test(file)) throw new Error('--env-file must name one environment file')

  const path = resolve(root, file)
  if (!existsSync(path)) throw new Error(`The selected deployment environment file does not exist: ${file}`)

  return path
}

interface RetirementConfig {
  cloud?: { retiredDomains?: unknown, [key: string]: unknown }
  sites?: Record<string, { domain?: unknown, aliases?: unknown[] } | null | undefined>
}

/** Explicit operator retirement keeps application names out of a shared host's config. */
export function deploymentRetirements<T extends RetirementConfig>(config: T, input?: string): T {
  if (input === undefined) return config

  const domains = [...new Set(input.split(',').map(domain => domain.trim().toLowerCase()))]
  if (!domains.length || domains.some(domain => domain.length > 253 || domain.replace(/^\*\./, '').split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))))
    throw new Error('--retire-domains must contain comma-separated hostnames')

  const declared = Object.values(config.sites ?? {})
    .flatMap(site => site ? [site.domain, ...(Array.isArray(site.aliases) ? site.aliases : [])] : [])
    .filter(Boolean)
    .map(domain => String(domain).toLowerCase())
  if (domains.some(domain => declared.includes(domain)))
    throw new Error('A retired domain is still declared in sites. Remove its site first.')

  const existingRetired = Array.isArray(config.cloud?.retiredDomains) ? config.cloud.retiredDomains.map(String) : []
  return { ...config, cloud: { ...config.cloud, retiredDomains: [...new Set([...existingRetired, ...domains])] } }
}

/**
 * Refuse provider paths that cannot preserve the selected runtime contract.
 *
 * `mode` is the config's deployment mode: AWS in server mode deploys one box
 * behind the same rpx gateway as Hetzner and ssh, so it takes both flags. A
 * caller that does not pass it gets the CloudFormation answer for AWS.
 */
export function validateDeploymentProviderInputs(provider: string, options: { envFile?: string, retireDomains?: string, mode?: 'server' | 'serverless' }): void {
  const box = provider === 'ssh' || provider === 'hetzner' || (provider === 'aws' && options.mode === 'server')
  if (options.envFile && !box && provider !== 'fly')
    throw new Error('--env-file requires a server-mode (SSH, Hetzner or AWS) or Fly deployment')
  if (options.retireDomains !== undefined && !box)
    throw new Error('--retire-domains requires a server-mode (SSH, Hetzner or AWS) gateway')
}

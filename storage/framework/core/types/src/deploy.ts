import type { CliOptions } from './cli'

/**
 * **Deploy Options**
 *
 * This configuration defines all of your deployment options. Because Stacks is fully-typed,
 * you may hover any of the options below and the definitions will be provided. In case
 * you have any questions, feel free to reach out via Discord or GitHub Discussions.
 */
export interface DeployOptions extends CliOptions {
  domain?: string
  envFile?: string
  retireDomains?: string
  deploy?: boolean
  prod?: boolean
  dev?: boolean
  staging?: boolean
  yes?: boolean
  site?: string
  docker?: boolean
  dryRun?: boolean
  /** `--plan`: the same preview as `--dry-run`, under the name the deploy docs use. */
  plan?: boolean
  /** Ship and start the release without publishing DNS: a new server is brought up before a cutover. */
  holdDns?: boolean
  json?: boolean
}

export type DeploymentSiteKind = 'bucket' | 'server-app' | 'server-static' | 'server-php' | 'redirect' | 'proxy'

export interface DeploymentPreviewSite {
  name: string
  kind: DeploymentSiteKind
  domains: string[]
  path: string
  root: string | null
  port: number | null
  build: string | null
  preStart: string[]
}

export interface DeploymentPreviewOperation {
  phase: 'validate' | 'infrastructure' | 'build' | 'package' | 'release' | 'runtime' | 'gateway' | 'dns' | 'tls' | 'mail' | 'container'
  label: string
  detail: string
  sites: string[]
}

export interface DeploymentPreview {
  version: 1
  dryRun: true
  project: {
    name: string
    slug: string
  }
  provider: string
  mode: string
  /** Which pipeline the deploy takes: one box through a ts-cloud driver, a CloudFormation stack, or Fly Machines. */
  pipeline: 'box' | 'cloudformation' | 'fly'
  environment: string
  region: string
  target: {
    site: string | null
    domain: string | null
    attachTo: string | null
  }
  sites: DeploymentPreviewSite[]
  /** The `infrastructure.compute.managedServices` the box pipeline installs, by name. */
  services: string[]
  operations: DeploymentPreviewOperation[]
  warnings: string[]
}

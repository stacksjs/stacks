import { describe, expect, it } from 'bun:test'
import { findCapability } from '@stacksjs/config'
import { resolveProvider } from '../src/commands/deploy'
import { resolveDeploymentMode, resolveDeployPipeline } from '../src/commands/deploy-box-pipeline'
import { isSshPipelineProvider } from '../src/commands/deploy-ssh-target'

/**
 * Which pipeline a deploy takes.
 *
 * `buddy deploy` has two of them and they share nothing: serverless AWS builds
 * a CloudFormation stack, while server mode (Hetzner, a plain SSH host, or an
 * EC2 instance) ships a tarball to one box through a ts-cloud driver. Within the
 * box pipeline, Hetzner and ssh are reached over SSH and AWS over SSM. An
 * unrecognised provider must land on the CloudFormation path rather than the
 * box one, because that is where it landed before, and that path refuses it.
 */

describe('resolveProvider', () => {
  it('reads the provider out of the config', () => {
    expect(resolveProvider({ cloud: { provider: 'ssh' } })).toBe('ssh')
    expect(resolveProvider({ cloud: { provider: 'hetzner' } })).toBe('hetzner')
  })

  it('falls back to aws when nothing declares one', () => {
    const previous = process.env.CLOUD_PROVIDER
    delete process.env.CLOUD_PROVIDER
    try {
      expect(resolveProvider({})).toBe('aws')
      expect(resolveProvider(undefined)).toBe('aws')
    }
    finally {
      if (previous !== undefined)
        process.env.CLOUD_PROVIDER = previous
    }
  })

  it('lets CLOUD_PROVIDER stand in for a config that does not declare one', () => {
    const previous = process.env.CLOUD_PROVIDER
    process.env.CLOUD_PROVIDER = 'ssh'
    try {
      expect(resolveProvider({})).toBe('ssh')
      // The config still wins; the env var only fills a gap.
      expect(resolveProvider({ cloud: { provider: 'hetzner' } })).toBe('hetzner')
    }
    finally {
      if (previous === undefined)
        delete process.env.CLOUD_PROVIDER
      else
        process.env.CLOUD_PROVIDER = previous
    }
  })
})

describe('the deploy fork', () => {
  it('sends hetzner and ssh down the SSH pipeline', () => {
    expect(isSshPipelineProvider(resolveProvider({ cloud: { provider: 'hetzner' } }))).toBe(true)
    expect(isSshPipelineProvider(resolveProvider({ cloud: { provider: 'ssh' } }))).toBe(true)
  })

  it('does not reach aws or anything unknown over SSH', () => {
    expect(isSshPipelineProvider(resolveProvider({ cloud: { provider: 'aws' } }))).toBe(false)
    expect(isSshPipelineProvider(resolveProvider({ cloud: { provider: 'linode' } }))).toBe(false)
  })

  it('sends aws server mode to the box pipeline and serverless to CloudFormation', () => {
    const route = (config: { cloud: { provider: string }, mode?: string }) => resolveDeployPipeline(resolveProvider(config), resolveDeploymentMode(config))
    expect(route({ cloud: { provider: 'aws' }, mode: 'server' })).toBe('box')
    expect(route({ cloud: { provider: 'aws' } })).toBe('box')
    expect(route({ cloud: { provider: 'aws' }, mode: 'serverless' })).toBe('cloudformation')
    expect(route({ cloud: { provider: 'linode' } })).toBe('cloudformation')
  })
})

describe('the capability registry', () => {
  it('declares the ssh deploy target, with what it cannot do', () => {
    const capability = findCapability('deploy', 'ts-cloud-ssh')
    expect(capability?.status).toBe('experimental')
    expect(capability?.topology).toBe('ssh-box-systemd-rpx')
    expect(capability?.limitations.join(' ')).toContain('private address')
  })

  it('leaves the hetzner target exactly as it was', () => {
    expect(findCapability('deploy', 'ts-cloud-hetzner')?.topology).toBe('hetzner-vm-systemd-rpx')
  })
})

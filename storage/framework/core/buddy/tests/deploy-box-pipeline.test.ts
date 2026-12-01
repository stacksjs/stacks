import { describe, expect, it } from 'bun:test'
import type { DeployOptions } from '@stacksjs/types'
import { deploymentDryRunRequested } from '../src/commands/deploy'
import { awsBoxDeployProblem, awsCredentialSource, awsSameBoxMailMessage, resolveDeploymentMode, resolveDeployPipeline, sshBoxRemote, usesBoxPipeline } from '../src/commands/deploy-box-pipeline'
import { deployTargetLabel } from '../src/commands/deploy-ssh-target'
import { validateDeploymentProviderInputs } from '../src/deployment-inputs'

describe('resolveDeployPipeline', () => {
  it('sends every server-mode provider to the box pipeline', () => {
    expect(resolveDeployPipeline('hetzner', 'server')).toBe('box')
    expect(resolveDeployPipeline('ssh', 'server')).toBe('box')
    expect(resolveDeployPipeline('aws', 'server')).toBe('box')
  })

  it('keeps serverless aws and unknown providers on CloudFormation, and fly on fly', () => {
    expect(resolveDeployPipeline('aws', 'serverless')).toBe('cloudformation')
    expect(resolveDeployPipeline('linode', 'server')).toBe('cloudformation')
    expect(resolveDeployPipeline('fly', 'server')).toBe('fly')
  })

  it('treats an unset or unknown mode as server', () => {
    expect(resolveDeploymentMode(undefined)).toBe('server')
    expect(resolveDeploymentMode({ mode: 'server' })).toBe('server')
    expect(resolveDeploymentMode({ mode: 'Serverless' })).toBe('server')
    expect(resolveDeploymentMode({ mode: 'serverless' })).toBe('serverless')
  })

  it('answers usesBoxPipeline the same way', () => {
    expect(usesBoxPipeline('aws', 'server')).toBe(true)
    expect(usesBoxPipeline('aws', 'serverless')).toBe(false)
  })
})

describe('aws box preflight', () => {
  it('refuses attachTo, which only resolves a Hetzner box', () => {
    expect(awsBoxDeployProblem({ cloud: { attachTo: 'stacks' } })).toContain('not supported for the aws provider')
    expect(awsBoxDeployProblem({ cloud: {} })).toBeUndefined()
    expect(awsBoxDeployProblem(undefined)).toBeUndefined()
  })

  it('names where credentials come from, or nothing when no local source has them', () => {
    expect(awsCredentialSource({ AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b' }, false)).toContain('AWS_ACCESS_KEY_ID')
    expect(awsCredentialSource({ AWS_ACCESS_KEY_ID: 'a' }, false)).toBeUndefined()
    expect(awsCredentialSource({ AWS_PROFILE: 'maps' }, false)).toContain('maps')
    expect(awsCredentialSource({}, true)).toBe('~/.aws/credentials')
    expect(awsCredentialSource({}, false)).toBeUndefined()
  })

  it('explains why mail is not reconciled on the instance itself', () => {
    expect(awsSameBoxMailMessage()).toContain('email.server.attachTo')
  })

  it('labels the target for log lines', () => {
    expect(deployTargetLabel('aws')).toBe('AWS EC2')
  })
})

describe('the ssh remote channel', () => {
  it('runs commands through the ssh helper with the target options', async () => {
    const calls: unknown[][] = []
    const remote = sshBoxRemote(
      { host: '198.51.100.7', user: 'root', port: 22, profile: 'generic', hostKey: 'accept-new' },
      async (...args) => {
        calls.push(args)
        return 'ok'
      },
      async () => '',
      () => 'unreachable',
    )
    expect(await remote.run('true', 10)).toBe('ok')
    expect(calls).toEqual([['198.51.100.7', 'true', { user: 'root', connectTimeoutSec: 10 }]])
  })

  it('pipes scripts through sudo for a non-root user and straight to bash for root', async () => {
    const seen: string[][] = []
    const runner = async (args: string[], input: string) => {
      seen.push([...args, `<<${input}`])
      return ''
    }
    await sshBoxRemote({ host: 'pi.local', user: 'pi', port: 22, profile: 'raspberry-pi', hostKey: 'pin' }, async () => '', runner, () => '').runScript('echo hi')
    await sshBoxRemote({ host: '198.51.100.7', user: 'root', port: 22, profile: 'generic', hostKey: 'accept-new' }, async () => '', runner, () => '').runScript('echo hi')

    expect(seen[0]?.slice(-6)).toEqual(['pi@pi.local', 'sudo', '-n', 'bash', '-s', '<<echo hi'])
    expect(seen[1]?.slice(-4)).toEqual(['root@198.51.100.7', 'bash', '-s', '<<echo hi'])
  })
})

describe('validateDeploymentProviderInputs on an aws box', () => {
  it('accepts --env-file and --retire-domains in server mode, as it does for hetzner', () => {
    expect(() => validateDeploymentProviderInputs('aws', { envFile: '.env.web', mode: 'server' })).not.toThrow()
    expect(() => validateDeploymentProviderInputs('aws', { retireDomains: 'old.example', mode: 'server' })).not.toThrow()
    expect(() => validateDeploymentProviderInputs('aws', { envFile: '.env.web', mode: 'serverless' })).toThrow('requires')
  })
})

describe('--plan', () => {
  it('is the same preview as --dry-run', () => {
    expect(deploymentDryRunRequested({} as DeployOptions, ['bun', 'buddy', 'deploy', '--plan'])).toBe(true)
    expect(deploymentDryRunRequested({ plan: true } as DeployOptions, [])).toBe(true)
    expect(deploymentDryRunRequested({} as DeployOptions, ['bun', 'buddy', 'deploy', '--dry-run'])).toBe(true)
    expect(deploymentDryRunRequested({} as DeployOptions, ['bun', 'buddy', 'deploy'])).toBe(false)
  })
})

import { describe, expect, it } from 'bun:test'
import { DeploymentRollbackError, deploymentRollbackInput } from './deployment-rollback'

describe('deployment rollback input', () => {
  it('normalizes a scoped rollback target', () => {
    expect(deploymentRollbackInput({ environment: 'Staging', site: 'Dashboard', release: 'Release-42' })).toEqual({
      environment: 'staging',
      site: 'dashboard',
      release: 'release-42',
    })
  })

  it('rejects shell syntax instead of forwarding it', () => {
    expect(() => deploymentRollbackInput({ environment: 'production; echo unsafe' })).toThrow()
  })

  it('rolls back the same environment Buddy would deploy', () => {
    expect(deploymentRollbackInput({ env: 'staging' }).environment).toBe('staging')
    expect(deploymentRollbackInput({ environment: 'Dev' }).environment).toBe('development')
    for (const environment of ['production', false, '', ['staging']])
      expect(() => deploymentRollbackInput({ environment, env: 'staging' })).toThrow(DeploymentRollbackError)
  })

  it('rejects ambiguous rollback targets before selecting a release or site', () => {
    for (const value of [false, 0, ['web'], []]) {
      expect(() => deploymentRollbackInput({ site: value })).toThrow(DeploymentRollbackError)
      expect(() => deploymentRollbackInput({ release: value })).toThrow(DeploymentRollbackError)
    }
    expect(() => deploymentRollbackInput({ release: 'v1', to: 'v2' })).toThrow('conflict')
    expect(deploymentRollbackInput({ release: ' ', to: 'V2' }).release).toBe('v2')
  })
})

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cloudDeploymentMode, cloudFormationDeployProblem } from '../src/deploy/mode'

/**
 * The CloudFormation deploy action only builds serverless stacks.
 *
 * In server mode it used to provision an EC2 instance and install a hardcoded
 * subscribers API on it as `stacks-api.service`, instead of the project
 * (stacksjs/stacks#3579). Server mode deploys through the box pipeline now, and
 * this action refuses it before building anything.
 */
describe('cloudFormationDeployProblem', () => {
  it('lets a serverless aws deploy through', () => {
    expect(cloudFormationDeployProblem('aws', 'serverless')).toBeUndefined()
    expect(cloudFormationDeployProblem(undefined, 'serverless')).toBeUndefined()
  })

  it('refuses server mode with a message that says what to do', () => {
    const problem = cloudFormationDeployProblem('aws', 'server')
    expect(problem).toContain('buddy deploy')
    expect(problem).toContain('serverless')
    expect(cloudFormationDeployProblem(undefined, 'server')).toBe(problem)
  })

  it('names an unsupported provider instead of provisioning a server for it', () => {
    expect(cloudFormationDeployProblem('linode', 'server')).toContain('\'linode\' has no server-mode deploy')
  })

  it('reads an unset mode as server', () => {
    expect(cloudDeploymentMode({})).toBe('server')
    expect(cloudDeploymentMode(undefined)).toBe('server')
    expect(cloudDeploymentMode({ mode: 'serverless' })).toBe('serverless')
  })
})

describe('the deploy action', () => {
  const source = readFileSync(join(import.meta.dir, '../src/deploy/index.ts'), 'utf8')

  it('checks the mode before it builds or creates anything', () => {
    const guard = source.indexOf('cloudFormationDeployProblem(')
    expect(guard).toBeGreaterThan(-1)
    expect(guard).toBeLessThan(source.indexOf('runBeforeDeployHook('))
    expect(guard).toBeLessThan(source.indexOf('deployStack('))
  })

  it('no longer carries the stub API or its systemd unit', () => {
    expect(source).not.toContain('stacks-api')
    expect(source).not.toContain('CREATE TABLE IF NOT EXISTS subscribers')
    expect(source).not.toContain('/var/www/api/server.ts')
  })
})

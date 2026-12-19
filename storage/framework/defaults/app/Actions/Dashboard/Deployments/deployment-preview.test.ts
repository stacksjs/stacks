import { describe, expect, it } from 'bun:test'
import type { DeploymentPreview } from '@stacksjs/types'
import { parseDeploymentPreview } from './deployment-preview'

const plan: DeploymentPreview = {
  version: 1,
  dryRun: true,
  project: { name: 'Acme', slug: 'acme' },
  provider: 'hetzner',
  mode: 'server',
  pipeline: 'box',
  services: [],
  environment: 'production',
  region: 'us-east-1',
  target: { site: null, domain: null, attachTo: null },
  sites: [],
  operations: [],
  warnings: [],
}

describe('dashboard deployment preview process', () => {
  it('extracts the versioned contract from Buddy output', () => {
    const output = `[env] loaded\nSTACKS_DEPLOY_PREVIEW_JSON=${JSON.stringify(plan)}\n`
    expect(parseDeploymentPreview(output)).toEqual(plan)
  })

  it('rejects missing and malformed preview contracts', () => {
    expect(() => parseDeploymentPreview('ordinary output')).toThrow('did not return')
    expect(() => parseDeploymentPreview('STACKS_DEPLOY_PREVIEW_JSON={}')).toThrow('invalid')
  })

  it('rejects partial plans before the review dialog tries to render them', () => {
    for (const patch of [
      { target: null },
      { sites: [{ name: 'app', domains: 'example.com' }] },
      { operations: [null] },
      { warnings: [false] },
      { environment: '' },
    ]) {
      const output = `STACKS_DEPLOY_PREVIEW_JSON=${JSON.stringify({ ...plan, ...patch })}`
      expect(() => parseDeploymentPreview(output)).toThrow('invalid')
    }
    expect(() => parseDeploymentPreview('STACKS_DEPLOY_PREVIEW_JSON={')).toThrow('invalid')
  })

  it('requires a single plan matching the requested environment and domain', () => {
    const output = `STACKS_DEPLOY_PREVIEW_JSON=${JSON.stringify(plan)}`
    expect(() => parseDeploymentPreview(`${output}\n${output}`)).toThrow('multiple')
    expect(() => parseDeploymentPreview(output, ['deploy', '--env', 'staging'])).toThrow('target')
    expect(() => parseDeploymentPreview(output, ['deploy', '--env', 'production', '--domain', 'app.test'])).toThrow('target')
    expect(parseDeploymentPreview(output, ['deploy', '--env', 'production'])).toEqual(plan)
  })
})

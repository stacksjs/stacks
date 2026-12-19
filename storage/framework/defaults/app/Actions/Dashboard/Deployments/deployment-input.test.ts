import { describe, expect, it } from 'bun:test'
import {
  averageRecordedDuration,
  booleanValue,
  deploymentCommandArgs,
  deploymentPreviewCommandArgs,
  deploymentDryRun,
  tailLines,
} from './deployment-input'

function record(duration: unknown) {
  return {
    get(key: string) {
      return key === 'duration' ? duration : undefined
    },
  }
}

describe('dashboard deployment inputs', () => {
  it('builds a non-interactive buddy command from validated arguments', () => {
    expect(deploymentCommandArgs({
      environment: 'staging',
      domain: 'app.example.com',
    })).toEqual([
      'deploy',
      '--env',
      'staging',
      '--no-interaction',
      '--yes',
      '--domain',
      'app.example.com',
    ])
  })

  it('rejects invalid command fields', () => {
    expect(() => deploymentCommandArgs({ environment: '../production' })).toThrow()
    expect(() => deploymentCommandArgs({ domain: 'not a domain' })).toThrow()
  })

  it('builds a non-mutating machine-readable preview command', () => {
    expect(deploymentPreviewCommandArgs({ environment: 'staging' })).toEqual([
      'deploy',
      '--env',
      'staging',
      '--dry-run',
      '--json',
      '--no-interaction',
    ])
  })

  it('aggregates only recorded durations', () => {
    expect(averageRecordedDuration([record(30), record('90'), record(null), record('bad')])).toBe(60)
    expect(averageRecordedDuration([record('bad')])).toBeNull()
  })

  it('normalizes booleans and tails persisted output', () => {
    expect(booleanValue('on')).toBe(true)
    expect(booleanValue('false')).toBe(false)
    expect(tailLines('one\ntwo\nthree', 2)).toBe('two\nthree')
  })

  it('never lets an ambiguous dry run request fall through to deployment', () => {
    expect(deploymentDryRun(undefined, ' ON ')).toBe(true)
    expect(deploymentDryRun('false', true)).toBe(true)
    expect(deploymentDryRun('0', false)).toBe(false)
    expect(deploymentDryRun()).toBe(false)
    expect(() => deploymentDryRun('ture')).toThrow('dry')
    expect(() => deploymentDryRun(['true'])).toThrow('dry')
  })

  it('uses the same explicit environment for preview and execution', () => {
    for (const args of [deploymentCommandArgs, deploymentPreviewCommandArgs]) {
      expect(args({ env: ' Dev ' })[2]).toBe('development')
      expect(args({ environment: 'prod', env: 'production' })[2]).toBe('production')
      expect(() => args({ environment: 'staging', env: 'prod' })).toThrow('conflict')
      for (const environment of ['', null, false, 0, ['qa']])
        expect(() => args({ environment })).toThrow('Environment')
    }
  })

  it('accepts a DNS name up to 253 characters without coercing domain options', () => {
    const domain = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`
    expect(deploymentCommandArgs({ domain })).toContain(domain)
    for (const invalid of [`${domain}d`, ['test.example.com'], false])
      expect(() => deploymentPreviewCommandArgs({ domain: invalid })).toThrow('Domain')
  })

  it('does not count whitespace, booleans or arrays as recorded durations', () => {
    expect(averageRecordedDuration([record('  '), record(true), record([12]), record(0), record('60')])).toBe(30)
  })

  it('counts actual terminal lines even when the last entry ends in a newline', () => {
    expect(tailLines('one\r\ntwo\r\nthree\r\n', 2)).toBe('two\nthree\n')
    expect(tailLines('one\ntwo\n', 1)).toBe('two\n')
    expect(tailLines('one\n\n', 1)).toBe('\n')
  })
})

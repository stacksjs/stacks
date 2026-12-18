import { describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import process from 'node:process'
import { config as rootConfig } from '@stacksjs/config'
import { config as coreConfig } from '@stacksjs/config/core-runtime'

const securityDir = resolve(import.meta.dir, '..')

describe('standalone @stacksjs/security declaration check (stacksjs/stacks#3708)', () => {
  it('shares the same live config proxy between @stacksjs/config/core-runtime and @stacksjs/config', () => {
    expect(coreConfig).toBe(rootConfig)
  })

  it('passes tsc --noEmit with isolatedDeclarations enabled from storage/framework/core/security', () => {
    const result = spawnSync(process.execPath, ['x', '--bun', 'tsc', '--noEmit', '--pretty', 'false'], {
      cwd: securityDir,
      encoding: 'utf8',
    })
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
  }, 30_000)
})

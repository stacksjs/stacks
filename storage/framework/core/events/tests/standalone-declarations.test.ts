import { describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import process from 'node:process'

const eventsDir = resolve(import.meta.dir, '..')

describe('standalone @stacksjs/events declaration check', () => {
  it('passes tsc --noEmit with isolatedDeclarations enabled from storage/framework/core/events', () => {
    const result = spawnSync(process.execPath, ['x', '--bun', 'tsc', '--noEmit', '--pretty', 'false'], {
      cwd: eventsDir,
      encoding: 'utf8',
    })
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
  }, 30_000)
})

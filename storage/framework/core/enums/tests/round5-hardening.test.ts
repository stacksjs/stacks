import { describe, expect, it } from 'bun:test'
import { Action, NpmScript } from '../src/index'

describe('@stacksjs/enums Round 5 hardening', () => {
  it('fixes bunx spelling in TestTypes and replaces dead UpgradeBun script path', () => {
    expect(NpmScript.TestTypes.startsWith('bunx ')).toBe(true)
    expect(NpmScript.TestTypes).not.toContain('bun x ')
    expect(NpmScript.UpgradeBun).toBe('bun upgrade')
    expect(Action.Release).toBe('release')
    expect(Action.RouteList).toBe('route/list')
    expect(Action.UpgradeBinary).toBe('upgrade/binary')
  })
})

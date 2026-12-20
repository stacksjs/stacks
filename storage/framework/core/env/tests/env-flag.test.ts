import { describe, expect, it } from 'bun:test'
import { envFlag } from '../src/utils'

describe('envFlag', () => {
  it('reads set values as on', () => {
    for (const value of ['1', 'true', 'TRUE', 'yes', 'on', 'app:*'])
      expect(envFlag(value), value).toBe(true)
  })

  it('reads unset, empty and the usual "off" spellings as off', () => {
    for (const value of [undefined, '', ' ', '0', 'false', 'False', 'no', 'off'])
      expect(envFlag(value), String(value)).toBe(false)
  })
})

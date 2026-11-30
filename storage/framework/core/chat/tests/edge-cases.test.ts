import { describe, expect, test } from 'bun:test'
import { send } from '../src'

describe('@stacksjs/chat driver dispatch edge cases', () => {
  test('send fails cleanly with structured error for unsupported driver names', async () => {
    const res = await send(
      { content: 'hello' },
      { driver: 'telegram' as 'slack' },
    )
    expect(res.success).toBe(false)
    expect(res.message).toContain('Unknown chat driver')
  })
})

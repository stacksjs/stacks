import { describe, expect, test } from 'bun:test'
import { merge } from '../src/merge'
import { objectPick } from '@stacksjs/objects'
import { isEmail, isJWT, random } from '@stacksjs/strings'

describe('@stacksjs/utils, strings, and objects security edge cases', () => {
  test('deep merge prevents __proto__ pollution and survives cyclic graphs without stack overflow', () => {
    const target: Record<string, unknown> = { a: 1 }
    const malicious = JSON.parse('{"__proto__":{"isAdmin":true},"b":2}')
    const merged = merge(target, malicious) as Record<string, unknown>
    expect(merged.a).toBe(1)
    expect(merged.b).toBe(2)
    expect(({} as Record<string, unknown>).isAdmin).toBeUndefined()

    const cyclic: Record<string, unknown> = { name: 'root' }
    cyclic.self = cyclic
    const dest = merge({}, cyclic) as Record<string, unknown>
    expect(dest.name).toBe('root')
  })

  test('objectPick ignores prototype-chain keys like toString and __proto__', () => {
    const obj = { id: 1, name: 'Stacks' }
    const picked = objectPick(obj, ['id', 'toString' as never, '__proto__' as never]) as Record<string, unknown>
    expect(picked.id).toBe(1)
    expect(Object.hasOwn(picked, 'toString')).toBe(false)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  test('isEmail and isJWT resist ReDoS on 10,000-character adversarial inputs', () => {
    const startEmail = performance.now()
    expect(isEmail(`${'a.'.repeat(5000)}@example.com`)).toBe(false)
    expect(isEmail(`${'a'.repeat(5000)}@${'b'.repeat(5000)}`)).toBe(false)
    expect(performance.now() - startEmail).toBeLessThan(50)

    const startJwt = performance.now()
    expect(isJWT(`${'a'.repeat(10000)}.${'b'.repeat(10000)}`)).toBe(false)
    expect(isJWT('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc123_-')).toBe(true)
    expect(isJWT('not.a.jwt.with.four')).toBe(false)
    expect(performance.now() - startJwt).toBeLessThan(50)
  })

  test('random() handles boundary lengths cleanly', () => {
    expect(random(0)).toBe('')
    expect(random(1)).toHaveLength(1)
    expect(random(64)).toHaveLength(64)
    expect(random(32)).not.toBe(random(32))
  })
})

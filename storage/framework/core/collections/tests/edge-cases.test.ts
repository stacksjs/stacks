import { describe, expect, test } from 'bun:test'
import { collect } from '../src'

describe('@stacksjs/collections edge cases', () => {
  test('handles empty collections across aggregations without throwing or returning NaN', () => {
    const empty = collect<number>([])
    expect(empty.count()).toBe(0)
    expect(empty.isEmpty()).toBe(true)
    expect(empty.isNotEmpty()).toBe(false)
    expect(empty.first()).toBeUndefined()
    expect(empty.last()).toBeUndefined()
    expect(empty.sum()).toBe(0)
    expect(empty.all()).toEqual([])
    expect(empty.unique().all()).toEqual([])
    expect(empty.chunk(3).all()).toEqual([])
  })

  test('handles null/undefined/falsy values and duplicate primitives cleanly', () => {
    const vals = collect<number | boolean | string | null | undefined>([0, false, '', null, undefined, 0, false])
    expect(vals.count()).toBe(7)
    expect(vals.filter(v => v !== null && v !== undefined).all()).toEqual([0, false, '', 0, false])
    expect(vals.unique().all()).toEqual([0, false, '', null, undefined])
  })

  test('groupBy uses a Map and survives prototype-named keys without polluting Object.prototype', () => {
    const rows = collect([
      { role: '__proto__', id: 1 },
      { role: 'constructor', id: 2 },
      { role: 'admin', id: 3 },
      { role: 'admin', id: 4 },
    ])
    const grouped = rows.groupBy('role')
    expect(grouped instanceof Map).toBe(true)
    expect(grouped.get('admin')?.count()).toBe(2)
    expect(grouped.get('__proto__')?.count()).toBe(1)
    expect(grouped.get('constructor')?.count()).toBe(1)
    expect(({} as Record<string, unknown>).id).toBeUndefined()
  })
})

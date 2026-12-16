import { describe, expect, test } from 'bun:test'
import {
  formatFrameLocation,
  isFrameworkFrame,
  isNativeFrame,
  parseStackLine,
  parseStackTrace,
  sanitizeFrameLocation,
  summarizeErrorLocation,
} from '../src/stack-trace'

describe('stack-trace parsing and formatting', () => {
  test('parses V8, Bun, and JavaScriptCore native frames cleanly without dangling parens', () => {
    expect(parseStackLine('    at map (native)')).toEqual({ fn: 'map', file: 'native', line: 0, column: 0 })
    expect(parseStackLine('    at Array.map (native:1:1)')).toEqual({ fn: 'Array.map', file: 'native', line: 1, column: 1 })
    expect(parseStackLine('    at map (native')).toEqual({ fn: 'map', file: 'native', line: 0, column: 0 })
    expect(parseStackLine('map@[native code]')).toEqual({ fn: 'map', file: 'native', line: 0, column: 0 })
    expect(parseStackLine('    at loadMembers (/app/app/Actions/Members.ts:42:13)')).toEqual({
      fn: 'loadMembers',
      file: '/app/app/Actions/Members.ts',
      line: 42,
      column: 13,
    })
  })

  test('sanitizeFrameLocation closes truncated parentheses and brackets', () => {
    expect(sanitizeFrameLocation('map (native')).toBe('map (native)')
    expect(sanitizeFrameLocation('Array.map (native)')).toBe('Array.map (native)')
    expect(sanitizeFrameLocation('handle (app/Actions/Index.ts:12')).toBe('handle (app/Actions/Index.ts:12)')
    expect(sanitizeFrameLocation('foo ([native code')).toBe('foo ([native code])')
  })

  test('marks native frames as framework/runtime frames and formats them with balanced parens', () => {
    expect(isNativeFrame('native')).toBe(true)
    expect(isNativeFrame('[native code]')).toBe(true)
    expect(isFrameworkFrame('native')).toBe(true)
    expect(formatFrameLocation({ function: 'map', file: 'native', line: 0, column: 0 })).toBe('map (native)')
    expect(formatFrameLocation({ function: 'query', file: 'app/Actions/Org.ts', line: 88, column: 4 })).toBe('query (app/Actions/Org.ts:88)')
  })

  test('summarizeErrorLocation prefers app frames over native and framework frames', () => {
    const stack = [
      'TypeError: groupBy(column): invalid column',
      '    at map (native)',
      '    at groupBy (/srv/storage/framework/core/query-builder/src/builder.ts:120:9)',
      '    at listRoles (/srv/app/Actions/Org/RolesAction.ts:42:18)',
    ].join('\n')

    expect(summarizeErrorLocation(stack, ['/srv'])).toBe('listRoles (app/Actions/Org/RolesAction.ts:42)')
  })

  test('summarizeErrorLocation falls back cleanly to a balanced native frame when no app frame exists', () => {
    const stack = [
      'TypeError: boom',
      '    at map (native)',
    ].join('\n')

    expect(parseStackTrace(stack)).toHaveLength(1)
    expect(summarizeErrorLocation(stack)).toBe('map (native)')
  })
})

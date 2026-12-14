import { describe, expect, it } from 'bun:test'
import { rewritePlaceholders, rowBool, rowNum, rowText } from '../src/sql-helpers'

describe('@stacksjs/database sql row helpers', () => {
  it('rewrites positional ? placeholders for Postgres while preserving string literals', () => {
    expect(rewritePlaceholders(`SELECT * FROM sites WHERE id = ? AND note <> 'why?' AND active = ?`, true))
      .toBe(`SELECT * FROM sites WHERE id = $1 AND note <> 'why?' AND active = $2`)
    expect(rewritePlaceholders('SELECT * FROM sites WHERE id = ?', false))
      .toBe('SELECT * FROM sites WHERE id = ?')
  })

  it('coerces booleans, text, and numbers safely across dialects', () => {
    expect(rowBool(true)).toBe(true)
    expect(rowBool('t')).toBe(true)
    expect(rowBool(1)).toBe(true)
    expect(rowBool('1')).toBe(true)
    expect(rowBool(false)).toBe(false)
    expect(rowBool('f')).toBe(false)
    expect(rowBool(0)).toBe(false)
    expect(rowBool(null)).toBe(false)
    expect(rowText(null)).toBe('')
    expect(rowText(42)).toBe('42')
    expect(rowNum('12.5')).toBe(12.5)
    expect(rowNum('nan')).toBe(0)
  })
})

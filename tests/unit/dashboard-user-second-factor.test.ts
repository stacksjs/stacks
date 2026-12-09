import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { addSecondFactorColumn, hasSecondFactorColumn, SECOND_FACTOR_COLUMN, SECOND_FACTOR_DISPLAY, SECOND_FACTOR_LABEL, SECOND_FACTOR_WORDS, secondFactorWords } from '../../storage/framework/defaults/app/Actions/Dashboard/Models/model-second-factor'
import { typeForColumn } from '../../storage/framework/defaults/app/Actions/Dashboard/Models/ModelShowAction'
import { modelListColumns } from '../../storage/framework/defaults/app/Actions/Dashboard/Models/model-write'
import { modelCellDisplay } from '../../storage/framework/defaults/functions/dashboard-model-format'

// The dashboard shows each user's second factor (stacksjs/stacks#3601): an
// authenticator app, a passkey, both or none, and whether they must have one.

const ROOT = join(import.meta.dir, '../..')
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8')
const account = { name: 'User', table: 'users', traits: { useAuth: { usePasskey: true } } }
const status = (totp: boolean, passkeys: number, required: boolean) => ({ totp, passkeys, required })

describe('what a cell says', () => {
  it('names the factors an account has, and a missing one only when it must have one', () => {
    expect(secondFactorWords(status(true, 2, true))).toBe('App and Passkey')
    expect(secondFactorWords(status(true, 0, false))).toBe('Authenticator App')
    expect(secondFactorWords(status(false, 1, true))).toBe('Passkey')
    expect(secondFactorWords(status(false, 0, true))).toBe('Required, Not Set Up')
    expect(secondFactorWords(status(false, 0, false))).toBe('Not Set Up')
  })

  it('draws a factor green, a required one that is missing red, and an optional one grey', () => {
    const cell = (words: string) => modelCellDisplay({ name: SECOND_FACTOR_COLUMN, format: SECOND_FACTOR_DISPLAY }, words)
    expect(cell(SECOND_FACTOR_WORDS.both)).toEqual({ kind: 'badge', text: 'App and Passkey', tone: 'positive' })
    expect(cell(SECOND_FACTOR_WORDS.app)?.tone).toBe('positive')
    expect(cell(SECOND_FACTOR_WORDS.passkey)?.tone).toBe('positive')
    expect(cell(SECOND_FACTOR_WORDS.missing)).toEqual({ kind: 'badge', text: 'Required, Not Set Up', tone: 'negative' })
    expect(cell(SECOND_FACTOR_WORDS.none)?.tone).toBe('neutral')
    // A word the column does not list reads as any badge does.
    expect(cell('pending')).toEqual({ kind: 'badge', text: 'Pending', tone: 'pending' })
    // Only its own words: not one an object inherits.
    expect(cell('constructor')).toEqual({ kind: 'badge', text: 'Constructor', tone: 'neutral' })
    // An anonymized account's cell is empty, as any empty cell is.
    expect(cell(null as never)).toBeNull()
  })
})

describe('the column', () => {
  it('is the account model\'s alone', () => {
    expect(hasSecondFactorColumn(account)).toBe(true)
    expect(hasSecondFactorColumn({ name: 'User', table: 'users', traits: {} })).toBe(false)
    expect(hasSecondFactorColumn({ name: 'Member', traits: { useAuth: true } })).toBe(false)
  })

  it('goes after the app flag, and each row gets its words', () => {
    const rows = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]
    const statuses = new Map([['1', status(true, 0, true)], ['2', status(false, 1, true)], ['3', status(false, 0, true)], ['4', status(false, 0, true)]])
    const columns = addSecondFactorColumn(['id', 'name', 'two_factor_enabled', 'created_at'], rows, 'id', statuses, new Set(['4']))
    expect(columns).toEqual(['id', 'name', 'two_factor_enabled', SECOND_FACTOR_COLUMN, 'created_at'])
    expect(rows.map(row => (row as Record<string, unknown>)[SECOND_FACTOR_COLUMN])).toEqual(['Authenticator App', 'Passkey', 'Required, Not Set Up', null])
    // Last, on a page without the flag.
    expect(addSecondFactorColumn(['id', 'name'], [{ id: 1 }], 'id', statuses)).toEqual(['id', 'name', SECOND_FACTOR_COLUMN])
  })

  it('leaves a table\'s own column by that name alone', () => {
    const rows = [{ id: 1, second_factor: 'stored' }]
    expect(addSecondFactorColumn(['id', 'second_factor'], rows, 'id', new Map([['1', status(true, 0, false)]]))).toEqual(['id', 'second_factor'])
    expect(rows[0]!.second_factor).toBe('stored')
  })

  it('is named in a list of columns as `secondFactor`, and headed Two-Factor', () => {
    expect(modelListColumns({ dashboard: { columns: ['name', 'secondFactor'] } }, ['id', 'name', SECOND_FACTOR_COLUMN]).columns).toEqual(['name', SECOND_FACTOR_COLUMN])
    expect(SECOND_FACTOR_LABEL).toBe('Two-Factor')
  })

  it('is read for the page\'s rows by the list action, and never searched', () => {
    const show = read('storage/framework/defaults/app/Actions/Dashboard/Models/ModelShowAction.ts')
    expect(show).toContain('const statuses = await mfaStatuses(response.rows.map(row => row[primaryKey] as number | string))')
    expect(show).toContain('response.columns = addSecondFactorColumn(response.columns, response.rows, primaryKey, statuses, new Set((response.anonymizedIds ?? []).map(String)))')
    expect(show).toContain('return { name, label: SECOND_FACTOR_LABEL, type: \'text\' as const, format: SECOND_FACTOR_DISPLAY }')
    expect(show).toContain('c.type === \'text\' && !(c.name === SECOND_FACTOR_COLUMN && hasSecondFactorColumn(Model))')
  })

  it('reads the app flag as yes or no, though SQLite and MySQL store it as 0 or 1', () => {
    expect(typeForColumn('two_factor_enabled', [0, 1], account)).toBe('boolean')
    expect(typeForColumn('two_factor_enabled', [true], account)).toBe('boolean')
    // A count is still a count.
    expect(typeForColumn('login_count', [4], account)).toBe('number')
  })
})

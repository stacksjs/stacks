import { describe, expect, it } from 'bun:test'
import { dashboardSource } from './dashboard-source'
import { resolve } from 'node:path'
import { compareTableValues, formatTableCsvValue, matchesTableColumnFilter } from '../../storage/framework/defaults/functions/dashboard-table-utils'

const ROOT = resolve(import.meta.dir, '../..')

function readSource(relPath: string): string {
  return dashboardSource(resolve(ROOT, relPath), 'utf8')
}

describe('Round 4 Commit 4a: Table.stx & Card.stx Core Fixes (#146-#148, #158-#159, #173)', () => {
  it('#146: nulls and empty values sort last in both ascending and descending order', () => {
    const values = [null, 'Bravo', '', 'Alpha', undefined, 'Charlie']
    const asc = values.slice().sort((a, b) => compareTableValues(a, b, 'text', 1))
    const desc = values.slice().sort((a, b) => compareTableValues(a, b, 'text', -1))

    expect(asc.slice(0, 3)).toEqual(['Alpha', 'Bravo', 'Charlie'])
    expect(desc.slice(0, 3)).toEqual(['Charlie', 'Bravo', 'Alpha'])
    // Missing values stay at the tail in both directions
    expect(asc.slice(3).every(v => v === null || v === undefined || v === '')).toBe(true)
    expect(desc.slice(3).every(v => v === null || v === undefined || v === '')).toBe(true)
  })

  it('#147: NaN and invalid dates sort deterministically last without breaking transitivity', () => {
    const nums = [NaN, 10, 'not-a-num', 2, Infinity, 5]
    const asc = nums.slice().sort((a, b) => compareTableValues(a, b, 'number', 1))
    const desc = nums.slice().sort((a, b) => compareTableValues(a, b, 'number', -1))
    expect(asc.slice(0, 3)).toEqual([2, 5, 10])
    expect(desc.slice(0, 3)).toEqual([10, 5, 2])

    const dates = ['invalid-date', '2026-05-01T00:00:00Z', '2026-01-01T00:00:00Z', 'bad']
    const datesAsc = dates.slice().sort((a, b) => compareTableValues(a, b, 'datetime', 1))
    const datesDesc = dates.slice().sort((a, b) => compareTableValues(a, b, 'datetime', -1))
    expect(datesAsc.slice(0, 2)).toEqual(['2026-01-01T00:00:00Z', '2026-05-01T00:00:00Z'])
    expect(datesDesc.slice(0, 2)).toEqual(['2026-05-01T00:00:00Z', '2026-01-01T00:00:00Z'])
  })

  it('#148: manualPagination skips selection pruning and client pruning calls emitSelection', () => {
    const tableSrc = readSource('storage/framework/defaults/resources/components/Dashboard/UI/Table.stx')
    expect(tableSrc).toContain('if (manualPagination())\n    return')
    expect(tableSrc).toContain('emitSelection(next)')
  })

  it('#158: sticky first column offsets for selectable checkboxes, uses z-30 corners, and Card avoids overflow-hidden clipping', () => {
    const tableSrc = readSource('storage/framework/defaults/resources/components/Dashboard/UI/Table.stx')
    expect(tableSrc).toContain('const stickyLeft = selectable() ? \'left-12\' : \'left-0\'')
    expect(tableSrc).toContain('const stickyZ = stickyHeader() ? \'z-30\' : \'z-20\'')
    expect(tableSrc).toContain('selectHeaderClass()')
    expect(tableSrc).toContain('selectCellClass()')

    const cardSrc = readSource('storage/framework/defaults/resources/components/Dashboard/UI/Card.stx')
    expect(cardSrc).toContain('overflow-visible')
    expect(cardSrc).not.toContain('overflow-hidden')
  })

  it('#159: filterOptions dropdown uses exact match and currency CSV export converts minor units to major decimals', () => {
    expect(matchesTableColumnFilter('active', 'active', true)).toBe(true)
    expect(matchesTableColumnFilter('inactive', 'active', true)).toBe(false)
    expect(matchesTableColumnFilter('Active', 'active', true)).toBe(true)
    // Free-text column filters still use substring matching
    expect(matchesTableColumnFilter('inactive', 'active', false)).toBe(true)

    expect(formatTableCsvValue(1999, 'currency', 'USD')).toBe('19.99')
    expect(formatTableCsvValue(1000, 'currency', 'JPY')).toBe('1000')
    expect(formatTableCsvValue(1500, 'currency', 'KWD')).toBe('1.500')
    expect(formatTableCsvValue(42, 'number')).toBe(42)
    expect(formatTableCsvValue(null, 'currency', 'USD')).toBeNull()
  })

  it('#173: Card uses h2 heading, Table scroll wrapper has tabindex=0, and column menu wires ARIA controls', () => {
    const cardSrc = readSource('storage/framework/defaults/resources/components/Dashboard/UI/Card.stx')
    expect(cardSrc).toContain('<h2 :if="liveTitle()"')
    expect(cardSrc).not.toContain('<h3 :if="liveTitle()"')

    const tableSrc = readSource('storage/framework/defaults/resources/components/Dashboard/UI/Table.stx')
    expect(tableSrc).toContain('tabindex="0" role="region" aria-label="Scrollable data table"')
    expect(tableSrc).toContain(':ariaControls="columnMenuId"')
    expect(tableSrc).toContain(':id="columnMenuId"')
    expect(tableSrc).toContain('role="menu"')

    const buttonSrc = readSource('storage/framework/defaults/resources/components/Dashboard/UI/Button.stx')
    expect(buttonSrc).toContain(':aria-controls="liveAriaControls() || undefined"')
  })
})

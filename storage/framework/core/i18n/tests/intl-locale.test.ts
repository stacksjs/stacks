import { describe, expect, it } from 'bun:test'
import { createI18n, formatCurrency, formatDate, formatDateTime, formatNumber, formatPlural, formatRelativeTime, getPluralCategory } from '../src/index'

describe('a locale written with an underscore', () => {
  it('formats like its hyphenated spelling instead of throwing', () => {
    expect(formatNumber(1234.5, {}, 'pt_BR')).toBe(formatNumber(1234.5, {}, 'pt-BR'))
    expect(formatCurrency(10, 'BRL', {}, 'pt_BR')).toBe(formatCurrency(10, 'BRL', {}, 'pt-BR'))
    expect(formatDate('2026-12-22', 'long', 'pt_BR')).toBe(formatDate('2026-12-22', 'long', 'pt-BR'))
    expect(formatPlural(1, 'pt_BR')).toBe('one')

    const i18n = createI18n({ locale: 'pt_BR', warnMissing: false, messages: { pt_BR: {} } })
    expect(i18n.n(1234.5)).toBe('1.234,5')
    expect(i18n.d(new Date('2026-12-22T12:00:00Z'))).toContain('2026')
  })

  it('has its language\'s plural rules', () => {
    expect(getPluralCategory(1, 'en_US')).toBe('one')
    expect(getPluralCategory(3, 'ru_RU')).toBe('few')
    expect(getPluralCategory(0, 'pt_BR')).toBe(getPluralCategory(0, 'pt-BR'))
  })
})

describe('a date with no time', () => {
  // The suite's own zone may be UTC, where the bug cannot be seen.
  it('is the same day in every time zone', async () => {
    for (const zone of ['America/Los_Angeles', 'UTC', 'Pacific/Auckland']) {
      const script = `
        import { formatDate, formatDateTime, formatRelativeTime } from '${import.meta.dir}/../src/formatter'
        console.log(JSON.stringify([
          formatDate('2026-12-22', 'long', 'en-US'),
          formatDateTime('2026-12-22', 'long', 'short', 'en-US'),
          formatRelativeTime('2026-12-22', new Date(2026, 11, 22, 0, 0, 0), 'long', 'en-US'),
        ]))`
      const child = Bun.spawn([process.execPath, '--no-env-file', '-e', script], { env: { ...process.env, TZ: zone }, stdout: 'pipe', stderr: 'pipe' })
      const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect(await child.exited, err).toBe(0)
      const [date, dateTime, relative] = JSON.parse(out.trim().split('\n').pop()!)
      expect(date, zone).toBe('December 22, 2026')
      expect(dateTime, zone).toContain('December 22, 2026')
      expect(relative, zone).toContain('0 seconds')
    }
  })

  it('leaves a moment in the zone it is asked for', () => {
    expect(formatDate('2026-12-22T02:00:00Z', { dateStyle: 'long', timeZone: 'America/Los_Angeles' }, 'en-US')).toBe('December 21, 2026')
    expect(typeof formatDateTime(Date.now())).toBe('string')
    expect(typeof formatRelativeTime(Date.now())).toBe('string')
  })
})

import { expect, test } from 'bun:test'
import { addTranslations, getLocale, setLocale, translatorFor } from '../src'

test('each reader is written to in their own language without changing the global one', async () => {
  addTranslations('en', { reader: { won: 'You won {points} points', ships: 'one ship | {count} ships' } })
  addTranslations('de', { reader: { won: 'Du hast {points} Punkte', ships: 'ein Schiff | {count} Schiffe' } })
  await translatorFor()
  setLocale('en')

  const [austrian, unknown, nobody] = await Promise.all([translatorFor('de_AT'), translatorFor('xx'), translatorFor(null)])
  expect(austrian.locale).toBe('de')
  expect(austrian.t('reader.won', { points: austrian.formatNumber(12500) })).toBe('Du hast 12.500 Punkte')
  expect(austrian.tc('reader.ships', 2)).toBe('2 Schiffe')
  expect(austrian.formatDate(new Date(2026, 2, 5), 'long')).toBe('5. März 2026')
  expect(unknown.locale).toBe('en')
  expect(nobody.t('reader.won', { points: nobody.formatNumber(12500) })).toBe('You won 12,500 points')
  expect(getLocale()).toBe('en')
})

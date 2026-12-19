import { describe, expect, it } from 'bun:test'
import { slugify } from '../src/slug'
import { titleCase, WORD_SEPARATORS } from '../src/title-case'
import { slug } from '../src/utils'

const EM_DASH = '\u2014'
const EN_DASH = '\u2013'

// A sweep for em-dashes in user-facing copy (cbc6e2c2ac) replaced these two
// with hyphens in data tables, where the dash is the subject.
describe('the dashes the em-dash sweep turned into hyphens', () => {
  it('titleCase capitalizes the word after an em or en dash', () => {
    expect(WORD_SEPARATORS.has(EM_DASH)).toBe(true)
    expect(WORD_SEPARATORS.has(EN_DASH)).toBe(true)
    expect(titleCase(`well${EM_DASH}known fact`)).toBe(`Well${EM_DASH}Known Fact`)
    expect(titleCase(`pages one${EN_DASH}two`)).toBe(`Pages One${EN_DASH}Two`)
  })

  it('an en dash separates the words of a slug', () => {
    expect(slug(`Pages 1${EN_DASH}10`)).toBe('pages-1-10')
    expect(slugify(`a ${EN_DASH} b`)).toBe('a-b')
  })
})

describe('every dash separates the words of a slug', () => {
  it('takes an em dash, a figure dash or a horizontal bar as well as an en dash', () => {
    expect(slug(`Rock${EM_DASH}Paper${EM_DASH}Scissors`)).toBe('rock-paper-scissors')
    expect(slugify(`a \u2012 b \u2015 c`)).toBe('a-b-c')
    expect(slugify(`Rock${EM_DASH}Paper`, { replacement: '_' })).toBe('Rock_Paper')
  })
})

it('slug retains strict lowercase defaults when customizing the separator or locale', () => {
  expect(slug('Hey There!', { replacement: '_' })).toBe('hey_there')
  expect(slug('Äpfel!', { locale: 'de' })).toBe('aepfel')
  expect(slug('Hey There!', { lower: false })).toBe('Hey-There')
  expect(slug('Hey There!', { strict: false })).toBe('hey-there!')
})

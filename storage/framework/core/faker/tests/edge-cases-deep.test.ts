import { describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { faker } from '../src/index'

describe('@stacksjs/faker deep edge cases', () => {
  test('datatype.array handles 0, negative, NaN, Infinity, and fractional lengths safely', () => {
    let calls = 0
    const gen = () => ++calls

    expect(faker.datatype.array(gen, 0)).toEqual([])
    expect(faker.datatype.array(gen, -5)).toEqual([])
    expect(faker.datatype.array(gen, Number.NaN)).toEqual([])
    expect(faker.datatype.array(gen, Number.POSITIVE_INFINITY)).toEqual([])
    expect(faker.datatype.array(gen, Number.NEGATIVE_INFINITY)).toEqual([])
    expect(calls).toBe(0)

    const fractional = faker.datatype.array(gen, 2.9)
    expect(fractional).toHaveLength(2)
    expect(calls).toBe(2)
  })

  test('image.url sanitizes invalid, negative, zero, NaN, Infinity, and float dimensions', () => {
    expect(faker.image.url({ width: 0, height: -10 })).toMatch(/^https:\/\/picsum\.photos\/seed\/[a-z0-9]+\/640\/480$/)
    expect(faker.image.url({ width: Number.NaN, height: Number.POSITIVE_INFINITY })).toMatch(/^https:\/\/picsum\.photos\/seed\/[a-z0-9]+\/640\/480$/)
    expect(faker.image.url({ width: 320.9, height: 240.7 })).toMatch(/^https:\/\/picsum\.photos\/seed\/[a-z0-9]+\/320\/240$/)
  })

  test('lorem methods handle 0, negative, NaN, Infinity, and reversed min/max ranges cleanly', () => {
    expect(faker.lorem.words(0)).toBe('')
    expect(faker.lorem.words(-3)).toBe('')
    expect(faker.lorem.words(Number.NaN).length).toBeGreaterThan(0)
    expect(faker.lorem.words(Number.POSITIVE_INFINITY).length).toBeGreaterThan(0)

    expect(faker.lorem.sentences(0)).toBe('')
    expect(faker.lorem.sentences(-2)).toBe('')
    expect(faker.lorem.sentences(Number.NaN).length).toBeGreaterThan(0)

    expect(faker.lorem.paragraph(0)).toBe('')
    expect(faker.lorem.paragraph(-1)).toBe('')
    expect(faker.lorem.paragraph(Number.NaN).length).toBeGreaterThan(0)

    expect(faker.lorem.paragraphs(0)).toBe('')
    expect(faker.lorem.paragraphs(-4)).toBe('')
    expect(faker.lorem.paragraphs({ min: 4, max: 2 }, '||').split('||').length).toBeGreaterThanOrEqual(2)

    expect(faker.lorem.text(0)).toBe('')
    expect(faker.lorem.text(-10)).toBe('')
    expect(faker.lorem.text(Number.NaN).length).toBeGreaterThan(0)

    expect(faker.lorem.slug(0)).toBe('')
    expect(faker.lorem.slug(-1)).toBe('')
    expect(faker.lorem.slug(Number.POSITIVE_INFINITY).length).toBeGreaterThan(0)

    expect(faker.lorem.lines(0)).toBe('')
    expect(faker.lorem.lines(-1)).toBe('')
    expect(faker.lorem.lines(Number.NaN).length).toBeGreaterThan(0)

    const reversedSentence = faker.lorem.sentence({ min: 5, max: 3 })
    const wordCount = reversedSentence.slice(0, -1).split(/\s+/).length
    expect(wordCount).toBeGreaterThanOrEqual(3)
    expect(wordCount).toBeLessThanOrEqual(5)
  })

  test('helpers throw descriptive errors on empty collections and preserve immutability', () => {
    expect(() => faker.helpers.arrayElement([])).toThrow('empty array')
    expect(() => faker.helpers.objectKey({})).toThrow('no keys')
    expect(() => faker.helpers.objectValue({})).toThrow('no values')

    const original = [1, 2, 3, 4, 5]
    const snapshot = [...original]
    const shuffled = faker.helpers.shuffle(original)
    expect(original).toEqual(snapshot)
    expect(shuffled).not.toBe(original)
    expect([...shuffled].sort((a, b) => a - b)).toEqual(snapshot)

    expect(faker.helpers.arrayElements(original, Number.POSITIVE_INFINITY)).toEqual([])
    expect(faker.helpers.arrayElements(original, Number.NEGATIVE_INFINITY)).toEqual([])
    expect(faker.helpers.arrayElements(original, 1.9)).toHaveLength(1)
  })

  test('helpers.slugify normalizes Unicode diacritics, punctuation, and empty strings', () => {
    expect(faker.helpers.slugify('')).toBe('')
    expect(faker.helpers.slugify('   !!!   ')).toBe('')
    expect(faker.helpers.slugify('Crème Brûlée & Café!')).toBe('creme-brulee-cafe')
    expect(faker.helpers.slugify('---Hello___World---')).toBe('hello-world')
  })

  test('helpers.maybe and datatype.boolean respect boundary probabilities 0 and 1', () => {
    let called = 0
    for (let i = 0; i < 20; i++) {
      expect(faker.helpers.maybe(() => ++called, { probability: 0 })).toBeUndefined()
      expect(faker.datatype.boolean(0)).toBe(false)
      expect(faker.datatype.boolean(1)).toBe(true)
    }
    expect(called).toBe(0)
    expect(faker.helpers.maybe(() => 'always', { probability: 1 })).toBe('always')
  })

  test('finance.creditCardNumber handles empty, literal-only, and hash patterns', () => {
    expect(faker.finance.creditCardNumber('')).toBe('')
    expect(faker.finance.creditCardNumber('NO-HASHES')).toBe('NO-HASHES')
    expect(faker.finance.creditCardNumber('4###-####-####-####')).toMatch(/^4\d{3}-\d{4}-\d{4}-\d{4}$/)
  })

  test('Proxy traps support "in", Object.keys, and getOwnPropertyDescriptor consistently', () => {
    expect('lorem' in faker).toBe(true)
    expect('datatype' in faker).toBe(true)
    expect('nonExistentPropXyz' in faker).toBe(false)
    const keys = Object.keys(faker)
    expect(keys).toContain('lorem')
    expect(keys).toContain('datatype')
    expect(keys).toContain('helpers')
    const desc = Object.getOwnPropertyDescriptor(faker, 'datatype')
    expect(desc?.enumerable).toBe(true)
    expect(desc?.value).toBe(faker.datatype)
  })
})

test('string generators reject unbounded lengths without entering the generator loop', () => {
  const result = Bun.spawnSync({
    cmd: [process.execPath, '-e', `
      import { faker } from './src/index'
      console.log(JSON.stringify([
        faker.string.alpha(Infinity),
        faker.string.alphanumeric({ length: Infinity }),
        faker.datatype.string(Infinity),
      ]))
    `],
    cwd: join(import.meta.dir, '..'),
    timeout: 2000,
  })
  expect(result.exitCode).toBe(0)
  expect(JSON.parse(result.stdout.toString())).toEqual(['', '', ''])
})

test('integer generators choose only whole values within fractional bounds', () => {
  const bounds = { min: -2.7, max: -1.9 }
  expect(faker.number.int(bounds)).toBe(-2)
  expect(faker.datatype.number(bounds)).toBe(-2)
  expect(() => faker.number.int({ min: 1.1, max: 1.9 })).toThrow(RangeError)
})

test('floating point factory values respect one-sided and precision-sensitive bounds', () => {
  expect(faker.datatype.float({ min: 42 })).toBeGreaterThanOrEqual(42)
  expect(faker.number.float({ max: -4 })).toBeLessThanOrEqual(-4)
  const narrow = { min: 0.002, max: 0.016, precision: 2 }
  for (let i = 0; i < 20; i++) {
    expect(faker.number.float(narrow)).toBe(0.01)
    expect(faker.location.latitude(narrow)).toBe(0.01)
    expect(faker.location.longitude(narrow)).toBe(0.01)
  }
  expect(() => faker.number.float({ min: 0.001, max: 0.002, fractionDigits: 2 })).toThrow(RangeError)
})

test('zero-count ranges produce the same empty lorem as explicit zero counts', () => {
  expect(faker.lorem.sentence({ min: 0, max: 0 })).toBe('')
  expect(faker.lorem.paragraphs({ min: 0, max: 0 })).toBe('')
})

test('subpixel image dimensions fall back to usable preview defaults', () => {
  expect(faker.image.url({ width: 0.5, height: 0.8 })).toEndWith('/640/480')
})

test('one-sided fractional bounds leave room for a representable value', () => {
  expect(faker.number.int({ max: -1.2 })).toBe(-2)
  expect(faker.number.float({ min: 42.001, precision: 2 })).toBe(42.01)
  expect(faker.datatype.float({ max: -1.001, precision: 2 })).toBe(-1.01)
})

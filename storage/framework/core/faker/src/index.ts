import { faker as baseFaker } from '@stacksjs/ts-faker'

/**
 * Compatibility layer for @faker-js/faker API
 * @stacksjs/ts-faker uses different module names, so we create aliases
 */

interface DatatypeCompatibility {
  /**
   * `boolean(0.2)` as well as `boolean({ probability: 0.2 })`.
   *
   * faker-js accepts both, factories in the wild are written both ways, and
   * this framework's own `ProductUnit` model uses the bare form - which was a
   * type error against a compatibility layer that only described the object.
   */
  boolean: (options?: number | { probability?: number }) => boolean
  number: (options?: { min?: number; max?: number }) => number
  float: (options?: { min?: number; max?: number; precision?: number }) => number
  uuid: () => string
  string: (length?: number) => string
  array: <T>(generator: () => T, length?: number) => T[]
}

// datatype module for boolean, number generation (compatibility with @faker-js/faker)
const datatype: DatatypeCompatibility = {
  boolean(options?: number | { probability?: number }): boolean {
    const probability = typeof options === 'number' ? options : options?.probability

    return baseFaker.random.boolean(probability)
  },
  number(options?: { min?: number; max?: number }): number {
    return number.int(options)
  },
  float(options?: { min?: number; max?: number; precision?: number }): number {
    return number.float(options)
  },
  uuid(): string {
    return baseFaker.string.uuid()
  },
  string(length?: number): string {
    return string.alphanumeric(length)
  },
  array<T>(generator: () => T, length?: number): T[] {
    if (length !== undefined) {
      if (!Number.isFinite(length) || length <= 0)
        return []
    }
    const arr: T[] = []
    const len = length !== undefined ? Math.floor(length) : baseFaker.number.int({ min: 1, max: 10 })
    for (let i = 0; i < len; i++) {
      arr.push(generator())
    }
    return arr
  },
}

interface NumberCompatibility {
  int: (options?: number | { min?: number, max?: number, precision?: number }) => number
  float: (options?: { min?: number, max?: number, precision?: number, fractionDigits?: number }) => number
}

type EnhancedNumber = Omit<typeof baseFaker.number, keyof NumberCompatibility> & NumberCompatibility

const number = Object.create(baseFaker.number) as EnhancedNumber
number.int = (options?: number | { min?: number, max?: number, precision?: number }): number => {
  const bounds = typeof options === 'number' ? { max: options } : options
  const min = bounds?.min === undefined ? Math.min(0, Math.floor(bounds?.max ?? 0)) : Math.ceil(bounds.min)
  const max = Math.floor(bounds?.max ?? Math.max(100, min))
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max)
    throw new RangeError('Expected a range containing a safe integer')

  return baseFaker.number.int({ min, max })
}
number.float = (options?: { min?: number, max?: number, precision?: number, fractionDigits?: number }): number => {
  const precision = options?.precision ?? options?.fractionDigits ?? 2
  const step = 10 ** -precision
  // An implied bound must allow the closest representable value on the
  // permitted side, even when the explicit endpoint rounds the other way.
  const roundUp = (value: number): number => {
    const rounded = Number(value.toFixed(precision))
    return rounded < value ? Number((rounded + step).toFixed(precision)) : rounded
  }
  const min = options?.min ?? -roundUp(Math.max(0, -(options?.max ?? 0)))
  const max = options?.max ?? roundUp(Math.max(1, min))
  if (!Number.isFinite(min) || !Number.isFinite(max) || min > max)
    throw new RangeError('Expected finite, ordered bounds')

  // Rounding to fixed precision can cross either endpoint. Move one
  // decimal step inward, keeping the same draw from the seeded generator.
  let value = baseFaker.number.float({ min, max, precision })

  if (value < min || value > max) {
    value = Number((value < min ? value + step : value - step).toFixed(precision))
  }

  if (!Number.isFinite(value) || value < min || value > max)
    throw new RangeError('No value in range at the requested precision')

  return value
}

type StringOptions = number | { length?: number, casing?: 'upper' | 'lower' | 'mixed' }

interface StringCompatibility {
  alpha: (options?: StringOptions) => string
  alphanumeric: (options?: StringOptions) => string
}

function stringOptions(options?: StringOptions) {
  const settings = typeof options === 'number' ? { length: options } : options
  const length = Math.floor(settings?.length ?? 10)
  return { ...settings, length: Number.isSafeInteger(length) && length > 0 ? length : 0 }
}

type EnhancedString = Omit<typeof baseFaker.string, keyof StringCompatibility> & StringCompatibility

const string = Object.create(baseFaker.string) as EnhancedString
string.alpha = options => baseFaker.string.alpha(stringOptions(options))
string.alphanumeric = options => baseFaker.string.alphanumeric(stringOptions(options))

interface FinanceCompatibility {
  creditCardNumber: (options?: string | { issuer?: string, formatted?: boolean }) => string
}

type EnhancedFinance = Omit<typeof baseFaker.finance, keyof FinanceCompatibility> & FinanceCompatibility

const finance = Object.create(baseFaker.finance) as EnhancedFinance
finance.creditCardNumber = (options?: string | { issuer?: string, formatted?: boolean }): string => {
  if (typeof options !== 'string') return baseFaker.finance.creditCardNumber(options)

  return options.replace(/#/g, () => baseFaker.string.numeric(1))
}

/**
 * Keep seeded image URLs usable in real UI previews. The underlying faker's
 * generic URL still targets the retired via.placeholder.com service, so
 * factories otherwise persist broken images into commerce and content data.
 */
const image = Object.create(baseFaker.image) as typeof baseFaker.image
image.url = (options?: { width?: number, height?: number }): string => {
  const rawWidth = options?.width
  const rawHeight = options?.height
  const width = typeof rawWidth === 'number' && Number.isFinite(rawWidth) && rawWidth >= 1 ? Math.floor(rawWidth) : 640
  const height = typeof rawHeight === 'number' && Number.isFinite(rawHeight) && rawHeight >= 1 ? Math.floor(rawHeight) : 480
  const seed = baseFaker.string.alphanumeric({ length: 12 }).toLowerCase()

  return `https://picsum.photos/seed/${seed}/${width}/${height}`
}

// location module (alias to address for @faker-js/faker compatibility)
const location = {
  street(): string {
    return baseFaker.address.street()
  },
  streetAddress(useFullAddress?: boolean): string {
    return baseFaker.address.streetAddress({ useFullAddress })
  },
  city(): string {
    return baseFaker.address.city()
  },
  state(): string {
    return baseFaker.address.state()
  },
  stateAbbr(): string {
    return baseFaker.address.stateAbbr()
  },
  country(): string {
    return baseFaker.address.country()
  },
  countryCode(): string {
    return baseFaker.address.countryCode()
  },
  zipCode(): string {
    return baseFaker.address.zipCode()
  },
  latitude(options?: { min?: number; max?: number; precision?: number }): number {
    return number.float({ min: options?.min ?? -90, max: options?.max ?? 90, precision: options?.precision ?? 4 })
  },
  longitude(options?: { min?: number; max?: number; precision?: number }): number {
    return number.float({ min: options?.min ?? -180, max: options?.max ?? 180, precision: options?.precision ?? 4 })
  },
  direction(): string {
    return baseFaker.address.direction()
  },
  buildingNumber(): string {
    return baseFaker.address.buildingNumber()
  },
}

// company module enhancements
interface CompanyCompatibility {
  name: () => string
  catchPhrase: () => string
  buzzPhrase: () => string
}

type EnhancedCompany = Omit<typeof baseFaker.company, keyof CompanyCompatibility> & CompanyCompatibility

const company = Object.create(baseFaker.company) as EnhancedCompany
company.name = (): string => {
  return baseFaker.company.name()
}
company.catchPhrase = (): string => {
  // @stacksjs/ts-faker might not have catchPhrase, generate similar content
  const co = baseFaker.company as { buzzPhrase?: () => string; catchphrase?: () => string }
  return co.buzzPhrase?.() ?? co.catchphrase?.() ?? `${baseFaker.word.adjective()} ${baseFaker.word.noun()}`
}
company.buzzPhrase = (): string => {
  const co = baseFaker.company as { buzzPhrase?: () => string }
  return co.buzzPhrase?.() ?? baseFaker.lorem.sentence(3)
}

// vehicle module enhancements
interface VehicleCompatibility {
  vrm: () => string
  vehicle: () => string
  type: () => string
  manufacturer: () => string
  model: () => string
  fuel: () => string
  vin: () => string
  color: () => string
}

type EnhancedVehicle = Omit<typeof baseFaker.vehicle, keyof VehicleCompatibility> & VehicleCompatibility

function randomInt(min: number, max: number): number {
  return baseFaker.random.int(min, max)
}

function randomPick<T>(items: readonly T[]): T {
  return items[randomInt(0, items.length - 1)] as T
}

const vehicle = Object.create(baseFaker.vehicle) as EnhancedVehicle
vehicle.vrm = (): string => {
  // UK Vehicle Registration Mark - generate a pattern like "AB12 CDE"
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
  const numbers = '0123456789'
  const l = () => letters[randomInt(0, letters.length - 1)]
  const n = () => numbers[randomInt(0, numbers.length - 1)]
  return `${l()}${l()}${n()}${n()} ${l()}${l()}${l()}`
}
vehicle.vehicle = (): string => {
  // Generate a vehicle description like "Toyota Camry" or "Ford F-150"
  const makes = ['Toyota', 'Honda', 'Ford', 'Chevrolet', 'BMW', 'Mercedes', 'Audi', 'Tesla', 'Nissan', 'Hyundai']
  const models = ['Sedan', 'SUV', 'Truck', 'Coupe', 'Hatchback', 'Wagon', 'Van', 'Crossover']
  return `${randomPick(makes)} ${randomPick(models)}`
}
vehicle.type = (): string => {
  const types = ['Sedan', 'SUV', 'Truck', 'Van', 'Coupe', 'Convertible', 'Wagon', 'Hatchback']
  return randomPick(types) ?? 'Sedan'
}
vehicle.manufacturer = (): string => {
  const manufacturers = ['Toyota', 'Honda', 'Ford', 'Chevrolet', 'BMW', 'Mercedes-Benz', 'Audi', 'Tesla', 'Nissan', 'Hyundai', 'Kia', 'Volkswagen']
  return randomPick(manufacturers) ?? 'Toyota'
}
vehicle.model = (): string => {
  const models = ['Camry', 'Accord', 'F-150', 'Silverado', '3 Series', 'C-Class', 'A4', 'Model 3', 'Altima', 'Elantra']
  return randomPick(models) ?? 'Camry'
}
vehicle.fuel = (): string => {
  const fuels = ['Gasoline', 'Diesel', 'Electric', 'Hybrid', 'Plug-in Hybrid']
  return randomPick(fuels) ?? 'Gasoline'
}
vehicle.vin = (): string => {
  // Generate a 17-character VIN
  const chars = '0123456789ABCDEFGHJKLMNPRSTUVWXYZ'
  let vin = ''

  for (let i = 0; i < 17; i++) {
    vin += chars[randomInt(0, chars.length - 1)]
  }

  return vin
}
vehicle.color = (): string => {
  const colors = ['Black', 'White', 'Silver', 'Gray', 'Red', 'Blue', 'Green', 'Brown', 'Orange', 'Yellow']
  return randomPick(colors) ?? 'Black'
}

interface HelpersCompatibility {
  arrayElement: <T>(array: T[]) => T
  arrayElements: <T>(array: T[], count?: number) => T[]
  shuffle: <T>(array: T[]) => T[]
  maybe: <T>(callback: () => T, options?: { probability?: number }) => T | undefined
  objectKey: <T extends object>(obj: T) => keyof T
  objectValue: <T extends object>(obj: T) => T[keyof T]
  slugify: (value: string) => string
}

type EnhancedHelpers = Omit<typeof baseFaker.helpers, keyof HelpersCompatibility> & HelpersCompatibility

// helpers module enhancements for @faker-js/faker compatibility
// Keep this annotation explicit. bun-plugin-dtsx cannot reliably infer a
// declaration for a spread object that also contains documented generic methods.
const helpers: EnhancedHelpers = Object.create(baseFaker.helpers) as EnhancedHelpers
helpers.arrayElement = <T>(array: T[]): T => {
  if (array.length === 0) throw new Error('arrayElement: cannot pick from an empty array')

  return array[randomInt(0, array.length - 1)] as T
}
helpers.arrayElements = <T>(array: T[], count?: number): T[] => {
  if (array.length === 0) return []

  if (count !== undefined) {
    if (!Number.isFinite(count) || count <= 0) return []

    const n = Math.min(Math.max(0, Math.floor(count)), array.length)
    return n === 0 ? [] : helpers.shuffle(array).slice(0, n)
  }

  const n = randomInt(1, array.length)
  return helpers.shuffle(array).slice(0, n)
}
/**
 * Fisher-Yates shuffle. Returns a new array; the input is not mutated.
 *
 * Uses the seeded PRNG from `baseFaker.random` so `faker.seed()` produces
 * deterministic shuffles.
 */
helpers.shuffle = <T>(array: T[]): T[] => {
  const a = [...array]

  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(0, i)
    const ai = a[i] as T
    const aj = a[j] as T
    a[i] = aj
    a[j] = ai
  }

  return a
}
helpers.maybe = <T>(callback: () => T, options?: { probability?: number }): T | undefined => {
  const probability = options?.probability ?? 0.5
  return baseFaker.random.boolean(probability) ? callback() : undefined
}
helpers.objectKey = <T extends object>(obj: T): keyof T => {
  const keys = Object.keys(obj) as (keyof T)[]
  if (keys.length === 0) throw new Error('objectKey: object has no keys')

  return keys[randomInt(0, keys.length - 1)] as keyof T
}
helpers.objectValue = <T extends object>(obj: T): T[keyof T] => {
  const values = Object.values(obj)
  if (values.length === 0) throw new Error('objectValue: object has no values')

  return values[randomInt(0, values.length - 1)] as T[keyof T]
}
helpers.slugify = (value: string): string => {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036F]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/**
 * Enhanced lorem module with better API
 */
interface LoremCompatibility {
  word: () => string
  words: (count?: number) => string
  sentence: (wordCount?: number | NumberRange) => string
  sentences: (count?: number, separator?: string) => string
  paragraph: (sentenceCount?: number) => string
  paragraphs: (count?: number | NumberRange, separator?: string) => string
  text: (length?: number) => string
  slug: (wordCount?: number) => string
  lines: (count?: number) => string
}

interface NumberRange {
  min: number
  max: number
}

function isNumberRange(value: unknown): value is NumberRange {
  return (
    typeof value === 'object'
    && value !== null
    && typeof (value as NumberRange).min === 'number'
    && typeof (value as NumberRange).max === 'number'
    && Number.isFinite((value as NumberRange).min)
    && Number.isFinite((value as NumberRange).max)
  )
}

function randomCount(range: NumberRange, minimum = 0): number {
  const lower = Math.max(minimum, Math.floor(Math.min(range.min, range.max)))
  const upper = Math.max(lower, Math.floor(Math.max(range.min, range.max)))
  return randomInt(lower, upper)
}

type EnhancedLorem = Omit<typeof baseFaker.lorem, keyof LoremCompatibility> & LoremCompatibility

const enhancedLorem: EnhancedLorem = Object.create(baseFaker.lorem) as EnhancedLorem

/**
 * Generate a random word
 */
enhancedLorem.word = (): string => {
  return baseFaker.lorem.word()
}

/**
 * Generate random words
 * @param count - Number of words (default: 3)
 */
enhancedLorem.words = (count?: number): string => {
  if (count === undefined)
    return baseFaker.lorem.words(3)
  if (!Number.isFinite(count))
    return baseFaker.lorem.words(3)

  const resolved = Math.floor(count)
  if (resolved <= 0)
    return ''

  return baseFaker.lorem.words(resolved)
}

/**
 * Generate a sentence with random words
 * @param wordCount - Exact word count, or an inclusive min/max range
 */
enhancedLorem.sentence = (wordCount?: number | NumberRange): string => {
  if (wordCount === undefined || wordCount === null)
    return baseFaker.lorem.sentence()

  if (typeof wordCount === 'object') {
    if (!isNumberRange(wordCount))
      return baseFaker.lorem.sentence()

    return enhancedLorem.sentence(randomCount(wordCount))
  }

  if (typeof wordCount === 'number') {
    if (!Number.isFinite(wordCount))
      return baseFaker.lorem.sentence()

    const resolved = Math.floor(wordCount)
    if (resolved <= 0)
      return ''

    return baseFaker.lorem.sentence(resolved)
  }

  return baseFaker.lorem.sentence()
}

/**
 * Generate multiple sentences
 * @param count - Number of sentences (default: 3)
 * @param separator - Separator between sentences (default: ' ')
 */
enhancedLorem.sentences = (count?: number, separator?: string): string => {
  if (count !== undefined && Number.isFinite(count)) {
    const resolved = Math.floor(count)
    if (resolved <= 0)
      return ''

    return baseFaker.lorem.sentences(resolved, separator ?? ' ')
  }

  return baseFaker.lorem.sentences(3, separator ?? ' ')
}

/**
 * Generate a paragraph
 * @param sentenceCount - Number of sentences in the paragraph
 */
enhancedLorem.paragraph = (sentenceCount?: number): string => {
  if (sentenceCount !== undefined && Number.isFinite(sentenceCount)) {
    const resolved = Math.floor(sentenceCount)
    if (resolved <= 0)
      return ''

    return baseFaker.lorem.paragraph(resolved)
  }

  return baseFaker.lorem.paragraph(undefined)
}

/**
 * Generate multiple paragraphs
 * @param count - Number of paragraphs, or an inclusive min/max range
 * @param separator - Separator between paragraphs (default: '\n\n')
 */
enhancedLorem.paragraphs = (count?: number | NumberRange, separator?: string): string => {
  let resolvedCount = 3
  if (isNumberRange(count))
    resolvedCount = randomCount(count)
  else if (typeof count === 'number' && Number.isFinite(count))
    resolvedCount = Math.max(0, Math.floor(count))

  return baseFaker.lorem.paragraphs(resolvedCount, separator ?? '\n\n')
}

/**
 * Generate lorem text of specified length
 * @param length - Target character length (default: 200)
 */
enhancedLorem.text = (length?: number): string => {
  if (length !== undefined) {
    if (!Number.isFinite(length))
      return baseFaker.lorem.text()

    const resolved = Math.floor(length)
    if (resolved <= 0)
      return ''

    return baseFaker.lorem.text(resolved)
  }

  return baseFaker.lorem.text()
}

/**
 * Generate a slug from lorem words
 * @param wordCount - Number of words in the slug (default: 3)
 */
enhancedLorem.slug = (wordCount?: number): string => {
  if (wordCount !== undefined && Number.isFinite(wordCount)) {
    const resolved = Math.floor(wordCount)
    if (resolved <= 0)
      return ''

    return baseFaker.lorem.slug(resolved)
  }

  return baseFaker.lorem.slug(3)
}

/**
 * Generate multiple lines of sentences
 * @param count - Number of lines (default: 3)
 */
enhancedLorem.lines = (count?: number): string => {
  if (count !== undefined && Number.isFinite(count)) {
    const resolved = Math.floor(count)
    if (resolved <= 0)
      return ''

    return baseFaker.lorem.lines(resolved)
  }

  return baseFaker.lorem.lines(3)
}

/**
 * Enhanced faker instance with improved lorem API and @faker-js/faker compatibility
 */
interface FakerCompatibility {
  lorem: typeof enhancedLorem
  datatype: typeof datatype
  image: typeof image
  location: typeof location
  company: typeof company
  vehicle: typeof vehicle
  helpers: typeof helpers
  number: typeof number
  string: typeof string
  finance: typeof finance
}

export type EnhancedFaker = Omit<typeof baseFaker, keyof FakerCompatibility> & FakerCompatibility

const fakerOverrides: Record<PropertyKey, unknown> = {
  lorem: enhancedLorem,
  datatype,
  image,
  location,
  company,
  vehicle,
  helpers,
  number,
  string,
  finance,
}

export const faker: EnhancedFaker = new Proxy(baseFaker, {
  get(target, prop, receiver) {
    if (Object.hasOwn(fakerOverrides, prop))
      return fakerOverrides[prop]

    const value = Reflect.get(target, prop, target)

    if (typeof value === 'function') {
      return (...args: unknown[]) => {
        const result = value.apply(target, args)
        if (result === target)
          return receiver
        if (result instanceof Promise)
          return result.then(resolved => (resolved === target ? receiver : resolved))

        return result
      }
    }

    return value
  },
  has(target, prop) {
    return Object.hasOwn(fakerOverrides, prop) || Reflect.has(target, prop)
  },
  ownKeys(target) {
    return Array.from(new Set([...Reflect.ownKeys(target), ...Reflect.ownKeys(fakerOverrides)]))
  },
  getOwnPropertyDescriptor(target, prop) {
    if (Object.hasOwn(fakerOverrides, prop)) {
      return {
        configurable: true,
        enumerable: true,
        writable: true,
        value: fakerOverrides[prop],
      }
    }

    return Reflect.getOwnPropertyDescriptor(target, prop)
  },
}) as unknown as EnhancedFaker

export type Faker = EnhancedFaker

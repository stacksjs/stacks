import { moneyInputError, parseMoneyInput } from '@stacksjs/commerce/money'
import { commerceTimestamp } from './commerce-record'

export interface CommerceProductRecord {
  id: string
  name: string
  /** The storefront address, /products/{slug} (stacksjs/stacks#3005). */
  slug: string
  description: string
  /** Integer minor units of the store currency (1999 is $19.99 in USD). */
  price: number
  imageUrl: string
  isAvailable: boolean
  /** Units on hand, or null when the product's stock is not tracked. */
  inventoryCount: number | null
  /** Minutes, or null when none is recorded. */
  preparationTime: number | null
  allergens: string[]
  nutritionalInfo: Record<string, string>
  nutritionalInfoRaw: string
  categoryId: string
  categoryName: string
  manufacturerId: string
  manufacturerName: string
  variantCount: number
  unitCount: number
  reviewCount: number
  createdAt: string
}

export interface CommerceProductSummary {
  total: number
  available: number
  unavailable: number
  outOfStock: number
  totalInventory: number
}

export interface ProductOption {
  id: string
  label: string
}

export interface ProductVariantDetail {
  id: string
  name: string
  type: string
  description: string
  options: string[]
  status: string
}

export interface ProductUnitDetail {
  id: string
  name: string
  abbreviation: string
  type: string
  description: string
  isDefault: boolean
}

export interface ProductReviewSummary {
  total: number
  approved: number
  pending: number
  averageRating: number
}

/**
 * The product form as the dashboard dialog holds it: every field is the text
 * the person typed, including the price in MAJOR units (`"19.99"`).
 */
export interface ProductFormFields {
  name: string
  slug: string
  description: string
  price: string
  imageUrl: string
  isAvailable: boolean
  /** Blank leaves the stock untracked. */
  inventoryCount: string
  preparationTime: string
  allergens: string
  nutritionalInfo: string
  categoryId: string
  manufacturerId: string
}

/** What the dialog sends to `POST`/`PATCH /api/dashboard/commerce/products`. */
export interface ProductWritePayload {
  name: string
  slug: string
  description: string
  /** Integer minor units, never a decimal (stacksjs/stacks#2851). */
  price: number
  imageUrl: string
  isAvailable: boolean
  inventoryCount: number | null
  preparationTime: number
  allergens: string
  nutritionalInfo: string
  categoryId: number | null
  manufacturerId: number | null
}

/** One minor unit (a cent in USD): the Product model's `price` minimum. */
export const MIN_PRODUCT_PRICE = 1

/** Why a typed price cannot be saved in `currency`, or `''` when it can. */
export function productPriceInputError(price: string, currency: string): string {
  return moneyInputError(price, currency, { min: MIN_PRODUCT_PRICE })
}

/**
 * The dialog's fields as the payload the products API stores.
 *
 * The one place a typed price becomes the stored integer: `"19.99"` in USD is
 * `1999`, by string arithmetic, so the dashboard writes the same unit the
 * catalog importer and order totals read. Throws `PriceFormatError` for a
 * price `productPriceInputError` would reject.
 */
export function productWritePayload(form: ProductFormFields, currency: string): ProductWritePayload {
  const allergens = form.allergens.split(',').map(item => item.trim()).filter(Boolean)
  return {
    name: form.name.trim(),
    slug: form.slug.trim(),
    description: form.description.trim(),
    price: parseMoneyInput(form.price, currency, { min: MIN_PRODUCT_PRICE }),
    imageUrl: form.imageUrl.trim(),
    isAvailable: form.isAvailable,
    inventoryCount: String(form.inventoryCount).trim() === '' ? null : Number(form.inventoryCount),
    preparationTime: Number(form.preparationTime),
    allergens: JSON.stringify(allergens),
    nutritionalInfo: form.nutritionalInfo.trim() || '{}',
    categoryId: form.categoryId ? Number(form.categoryId) : null,
    manufacturerId: form.manufacturerId ? Number(form.manufacturerId) : null,
  }
}

function value(record: unknown, ...keys: string[]): unknown {
  if (!record || typeof record !== 'object')
    return undefined

  const rec = record as Record<string, unknown> & { get?: (key: string) => unknown }

  for (const key of keys) {
    const result = typeof rec.get === 'function' ? rec.get(key) : rec[key]
    if (result !== null && result !== undefined)
      return result
  }

  return undefined
}

function recordError(source: string, field: string, expectation: string): TypeError {
  return new TypeError(`${source}.${field} must be ${expectation}.`)
}

function optionalText(input: unknown, source: string, field: string): string {
  if (input === null || input === undefined || input === '')
    return ''
  if (typeof input !== 'string')
    throw recordError(source, field, 'a string or null')

  return input.trim()
}

function requiredText(input: unknown, source: string, field: string): string {
  const result = optionalText(input, source, field)
  if (!result)
    throw recordError(source, field, 'a non-empty string')

  return result
}

function identifier(input: unknown, source: string, field = 'id'): string {
  if (typeof input === 'string' && input.trim())
    return input.trim()
  if (typeof input === 'number' && Number.isSafeInteger(input) && input > 0)
    return String(input)
  if (typeof input === 'bigint' && input > 0)
    return String(input)

  throw recordError(source, field, 'a positive integer or non-empty string')
}

function number(input: unknown, source: string, field: string, options: { min?: number, max?: number } = {}): number {
  const result = typeof input === 'number'
    ? input
    : typeof input === 'string' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(input.trim())
      ? Number(input)
      : Number.NaN
  if (!Number.isFinite(result))
    throw recordError(source, field, 'a finite number')
  if (options.min !== undefined && result < options.min)
    throw recordError(source, field, `at least ${options.min}`)
  if (options.max !== undefined && result > options.max)
    throw recordError(source, field, `at most ${options.max}`)

  return result
}

function optionalNumber(input: unknown, source: string, field: string, options: { min?: number, max?: number } = {}): number | null {
  return input === null || input === undefined ? null : number(input, source, field, options)
}

function boolean(input: unknown, source: string, field: string): boolean {
  if (input === true || input === 1 || input === '1' || input === 'true')
    return true
  if (input === false || input === 0 || input === '0' || input === 'false')
    return false

  throw recordError(source, field, 'a boolean')
}

function stringArray(input: unknown, source: string, field: string): string[] {
  const raw = optionalText(input, source, field)
  if (!raw)
    return []

  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed))
      throw recordError(source, field, 'a JSON string array')
    if (!parsed.every(item => typeof item === 'string'))
      throw recordError(source, field, 'a JSON string array')

    return parsed.map(item => item.trim()).filter(Boolean)
  }
  catch (error) {
    if (error instanceof TypeError)
      throw error
    if (/^\s*[\[{]/.test(raw))
      throw recordError(source, field, 'valid JSON or a legacy comma-delimited string')
  }

  return raw.split(',').map(item => item.trim()).filter(Boolean)
}

function stringRecord(input: unknown, source: string, field: string): Record<string, string> {
  const raw = optionalText(input, source, field)
  if (!raw)
    return {}

  let parsed: unknown

  try {
    parsed = JSON.parse(raw)
  }
  catch {
    throw recordError(source, field, 'a valid JSON object')
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw recordError(source, field, 'a valid JSON object')

  const entries = Object.entries(parsed)
  if (!entries.every(([, result]) =>
    result === null || ['string', 'number', 'boolean'].includes(typeof result),
  )) {
    throw recordError(source, field, 'a JSON object containing primitive values')
  }

  return Object.fromEntries(entries.map(([key, result]) => [key, result === null ? '' : String(result)]))
}

export function commerceRecordIdentifier(record: unknown, source: string, ...keys: string[]): string {
  return identifier(value(record, ...(keys.length ? keys : ['id'])), source, keys[0] || 'id')
}

export function normalizeCommerceCurrency(input: unknown): string {
  const currency = requiredText(input, 'Commerce configuration', 'currency').toUpperCase()
  if (!/^[A-Z]{3}$/.test(currency))
    throw recordError('Commerce configuration', 'currency', 'a three-letter currency code')

  return currency
}

export function countProductRelations(records: readonly unknown[]): Map<string, number> {
  const counts = new Map<string, number>()

  for (const [index, record] of records.entries()) {
    const productId = identifier(value(record, 'product_id', 'productId'), `Product relation ${index + 1}`, 'product_id')
    counts.set(productId, (counts.get(productId) || 0) + 1)
  }

  return counts
}

export function normalizeCommerceProductRecord(
  product: unknown,
  categories: Map<string, string>,
  manufacturers: Map<string, string>,
  variantCounts: Map<string, number>,
  unitCounts: Map<string, number>,
  reviewCounts: Map<string, number>,
): CommerceProductRecord {
  const id = identifier(value(product, 'id', 'uuid'), 'Product')
  const source = `Product ${id}`
  const categoryValue = value(product, 'category_id', 'categoryId')
  const manufacturerValue = value(product, 'manufacturer_id', 'manufacturerId')
  const categoryId = categoryValue === null || categoryValue === undefined || categoryValue === ''
    ? ''
    : identifier(categoryValue, source, 'category_id')
  const manufacturerId = manufacturerValue === null || manufacturerValue === undefined || manufacturerValue === ''
    ? ''
    : identifier(manufacturerValue, source, 'manufacturer_id')
  const nutritionalInfoRaw = optionalText(value(product, 'nutritional_info', 'nutritionalInfo'), source, 'nutritional_info')

  if (categoryId && !categories.has(categoryId))
    throw new TypeError(`${source}.category_id references missing Category ${categoryId}.`)
  if (manufacturerId && !manufacturers.has(manufacturerId))
    throw new TypeError(`${source}.manufacturer_id references missing Manufacturer ${manufacturerId}.`)

  return {
    id,
    name: requiredText(value(product, 'name'), source, 'name'),
    slug: requiredText(value(product, 'slug'), source, 'slug'),
    description: optionalText(value(product, 'description'), source, 'description'),
    price: number(value(product, 'price'), source, 'price', { min: 0 }),
    imageUrl: optionalText(value(product, 'image_url', 'imageUrl'), source, 'image_url'),
    isAvailable: boolean(value(product, 'is_available', 'isAvailable'), source, 'is_available'),
    inventoryCount: optionalNumber(value(product, 'inventory_count', 'inventoryCount'), source, 'inventory_count', { min: 0 }),
    preparationTime: optionalNumber(value(product, 'preparation_time', 'preparationTime'), source, 'preparation_time', { min: 1 }),
    allergens: stringArray(value(product, 'allergens'), source, 'allergens'),
    nutritionalInfo: stringRecord(nutritionalInfoRaw, source, 'nutritional_info'),
    nutritionalInfoRaw,
    categoryId,
    categoryName: categoryId ? categories.get(categoryId)! : 'Unassigned category',
    manufacturerId,
    manufacturerName: manufacturerId ? manufacturers.get(manufacturerId)! : 'Unassigned manufacturer',
    variantCount: variantCounts.get(id) || 0,
    unitCount: unitCounts.get(id) || 0,
    reviewCount: reviewCounts.get(id) || 0,
    createdAt: commerceTimestamp(value(product, 'created_at', 'createdAt'), source, 'created_at'),
  }
}

export function normalizeProductOption(record: unknown): ProductOption {
  const id = identifier(value(record, 'id'), 'Category')
  return { id, label: requiredText(value(record, 'name'), `Category ${id}`, 'name') }
}

export function normalizeManufacturerOption(record: unknown): ProductOption {
  const id = identifier(value(record, 'id'), 'Manufacturer')
  return { id, label: requiredText(value(record, 'manufacturer'), `Manufacturer ${id}`, 'manufacturer') }
}

export function normalizeProductVariantDetail(record: unknown): ProductVariantDetail {
  const id = identifier(value(record, 'id'), 'ProductVariant')
  const source = `ProductVariant ${id}`
  return {
    id,
    name: requiredText(value(record, 'variant'), source, 'variant'),
    type: requiredText(value(record, 'type'), source, 'type'),
    description: optionalText(value(record, 'description'), source, 'description'),
    options: stringArray(value(record, 'options'), source, 'options'),
    status: requiredText(value(record, 'status'), source, 'status'),
  }
}

export function normalizeProductUnitDetail(record: unknown): ProductUnitDetail {
  const id = identifier(value(record, 'id'), 'ProductUnit')
  const source = `ProductUnit ${id}`
  return {
    id,
    name: requiredText(value(record, 'name'), source, 'name'),
    abbreviation: requiredText(value(record, 'abbreviation'), source, 'abbreviation'),
    type: requiredText(value(record, 'type'), source, 'type'),
    description: optionalText(value(record, 'description'), source, 'description'),
    isDefault: boolean(value(record, 'is_default', 'isDefault'), source, 'is_default'),
  }
}

/** Whether there is any to sell: a product whose stock is not tracked always has some. */
export function inStock(product: { inventoryCount: number | null }): boolean {
  return product.inventoryCount === null || product.inventoryCount > 0
}

export function summarizeCommerceProducts(records: CommerceProductRecord[]): CommerceProductSummary {
  return {
    total: records.length,
    available: records.filter(record => record.isAvailable).length,
    unavailable: records.filter(record => !record.isAvailable).length,
    outOfStock: records.filter(record => record.inventoryCount === 0).length,
    totalInventory: records.reduce((sum, record) => sum + (record.inventoryCount ?? 0), 0),
  }
}

export function summarizeProductReviews(records: readonly unknown[]): ProductReviewSummary {
  // A review can be words without stars; it counts toward the total, not the
  // average.
  const ratings = records.flatMap((record, index) => {
    const rating = value(record, 'rating')
    return rating === null || rating === undefined
      ? []
      : [number(rating, `Review ${index + 1}`, 'rating', { min: 1, max: 5 })]
  })
  const approved = records.filter((record, index) =>
    boolean(value(record, 'is_approved', 'isApproved'), `Review ${index + 1}`, 'is_approved'),
  ).length
  return {
    total: records.length,
    approved,
    pending: records.length - approved,
    averageRating: ratings.length > 0
      ? Math.round(ratings.reduce((sum, rating) => sum + rating, 0) / ratings.length * 10) / 10
      : 0,
  }
}

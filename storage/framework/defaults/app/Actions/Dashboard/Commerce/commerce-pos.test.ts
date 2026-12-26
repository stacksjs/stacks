import { describe, expect, it } from 'bun:test'
import {
  calculateCommercePosSale,
  deriveCommercePosTaxRate,
  parseCommercePosLines,
  selectCommercePosTaxRate,
} from './commerce-pos'

describe('dashboard commerce POS helpers', () => {
  it('merges duplicate checkout lines and preserves instructions', () => {
    expect(parseCommercePosLines([
      { productId: 7, quantity: 2, specialInstructions: 'Gift wrap' },
      { productId: 7, quantity: 1 },
    ])).toEqual({
      lines: [{ productId: 7, quantity: 3, specialInstructions: 'Gift wrap' }],
      error: '',
    })
  })

  it('rejects invalid quantities before any write occurs', () => {
    const result = parseCommercePosLines([{ productId: 4, quantity: 0 }])
    expect(result.lines).toEqual([])
    expect(result.error).toContain('between 1 and 999')
  })

  it('recomputes server-authoritative totals from persisted prices, in minor units', () => {
    const sale = calculateCommercePosSale([
      {
        id: '4',
        name: 'Widget',
        description: '',
        price: 1250,
        isAvailable: true,
        inventoryCount: 20,
        preparationTime: 4,
        allergens: [],
        categoryId: '',
        categoryName: 'Unassigned category',
      },
    ], [{ productId: 4, quantity: 3, specialInstructions: '' }], 8.25)
    // $12.50 x 3 = $37.50; 8.25% of it is 309.375 cents, which rounds to 309.
    expect(sale.lines[0]?.lineTotal).toBe(3750)
    expect(sale.subtotal).toBe(3750)
    expect(sale.taxAmount).toBe(309)
    expect(sale.totalAmount).toBe(4059)
  })

  it('refuses a product whose price is not integer minor units (stacksjs/stacks#2851)', () => {
    expect(() => calculateCommercePosSale([
      {
        id: '4',
        name: 'Widget',
        description: '',
        price: 12.5,
        isAvailable: true,
        inventoryCount: 20,
        preparationTime: 4,
        allergens: [],
        categoryId: '',
        categoryName: 'Unassigned category',
      },
    ], [{ productId: 4, quantity: 1, specialInstructions: '' }], 0))
      .toThrow('expected integer minor units')
  })

  it('chooses an active default tax rate', () => {
    const rows = [
      { id: 1, status: 'active', is_default: 0, rate: 5 },
      { id: 2, status: 'active', is_default: 1, rate: 7.5 },
      { id: 3, status: 'inactive', is_default: 1, rate: 99 },
    ]
    expect(selectCommercePosTaxRate(rows)).toBe(7.5)
  })

  it('reconstructs persisted receipt tax rates', () => {
    expect(deriveCommercePosTaxRate(3138, 1255.2)).toBe(40)
    expect(deriveCommercePosTaxRate(0, 0)).toBe(0)
    expect(() => deriveCommercePosTaxRate(0, 10)).toThrow('cannot contain tax')
    expect(() => deriveCommercePosTaxRate(100, -1)).toThrow('non-negative')
  })

  it('validates persisted tax rates', () => {
    expect(() => selectCommercePosTaxRate([{ id: 1, status: 'active', is_default: false, rate: 'invalid' }]))
      .toThrow('TaxRate 1.rate must be a finite number')
  })

  it('refuses quantities above persisted inventory', () => {
    expect(() => calculateCommercePosSale([
      {
        id: '4',
        name: 'Widget',
        description: '',
        price: 1250,
        isAvailable: true,
        inventoryCount: 2,
        preparationTime: 4,
        allergens: [],
        categoryId: '',
        categoryName: 'Unassigned category',
      },
    ], [{ productId: 4, quantity: 3, specialInstructions: '' }], 0))
      .toThrow('has only 2 available')
  })
})

it('sells any quantity of a product whose stock is not tracked', () => {
  const product = {
    id: '4', name: 'Coffee', description: '', price: 300, isAvailable: true,
    inventoryCount: null, preparationTime: null, allergens: [], categoryId: '', categoryName: 'Unassigned category',
  }
  expect(calculateCommercePosSale([product], [{ productId: 4, quantity: 900, specialInstructions: '' }], 0).totalAmount).toBe(270_000)
})

it('rounds exact POS half-cent taxes up and refuses totals beyond integer precision', () => {
  const product = {
    id: '4', name: 'Widget', description: '', price: 2500, isAvailable: true,
    inventoryCount: 20, preparationTime: 4, allergens: [], categoryId: '', categoryName: 'Unassigned category',
  }
  const line = { productId: 4, quantity: 1, specialInstructions: '' }
  expect(calculateCommercePosSale([product], [line], 3.26)).toMatchObject({ taxAmount: 82, totalAmount: 2582 })
  expect(calculateCommercePosSale([product], [line], 3.2599).taxAmount).toBe(81)
  const costly = { ...product, price: Number.MAX_SAFE_INTEGER }
  expect(() => calculateCommercePosSale([costly], [line], 5)).toThrow('safe integer')
  expect(() => calculateCommercePosSale([costly], [{ ...line, quantity: 2 }], 0)).toThrow('safe integer')
})

it('refuses ambiguous product IDs and conflicting instructions before merging POS lines', () => {
  const line = { productId: 2, quantity: 1, specialInstructions: 'No ice' }
  expect(parseCommercePosLines([line, { ...line, specialInstructions: 'Extra ice' }]).error).toContain('instructions')
  expect(parseCommercePosLines([{ ...line, productId: Number.MAX_SAFE_INTEGER + 1 }]).error).toContain('valid product')
  expect(parseCommercePosLines([line, { ...line, specialInstructions: ' No ice ' }]).lines).toEqual([{ ...line, quantity: 2 }])
})

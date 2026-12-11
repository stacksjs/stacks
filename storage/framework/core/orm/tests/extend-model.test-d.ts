/**
 * `extendModel` is typed by the merge it performs.
 *
 * It used to return the generic definition's model, which typed every query
 * method as possibly absent and every column as unknown, so an app that
 * extended `User` with one column could no longer call `User.where(...)`
 * without a cast. Its type now follows `mergeModelDefinition`: the base's
 * attributes, the extension's added and replaced ones, unioned relations and
 * traits merged key by key.
 */

// eslint-disable-next-line pickier/no-import-dist
import { schema } from '../../validation/dist'
// eslint-disable-next-line pickier/no-import-dist
import { defineModel } from '../dist/define-model'
// eslint-disable-next-line pickier/no-import-dist
import type { ExtendedDefinition } from '../dist/extend-model'
// eslint-disable-next-line pickier/no-import-dist
import { extendModel } from '../dist/extend-model'

type Equal<TLeft, TRight> =
  (<T>() => T extends TLeft ? 1 : 2) extends
  (<T>() => T extends TRight ? 1 : 2)
    ? true
    : false
type Expect<T extends true> = T

const Order = defineModel({
  name: 'Order',
  table: 'orders',
  belongsTo: ['Customer'],
  traits: { useTimestamps: true },
  attributes: {
    status: { fillable: true, validation: { rule: schema.enum(['open', 'paid']) } },
    total: { fillable: true, validation: { rule: schema.number() } },
  },
})

const ShopOrder = extendModel(Order, {
  belongsTo: ['Store'],
  attributes: {
    pickupCode: { fillable: true, validation: { rule: schema.string() } },
  },
})

// The query methods are there, for the base's columns and the added one.
ShopOrder.where('status', 'paid')
ShopOrder.where('total', '>=', 10)
ShopOrder.where('pickupCode', 'A1')
ShopOrder.whereIn('status', ['open'])
// @ts-expect-error unknown columns never enter a query, extended or not
ShopOrder.where('missing', 'value')
// @ts-expect-error where values still follow the column
ShopOrder.where('total', 'many')

export async function rows(): Promise<void> {
  const order = await ShopOrder.where('status', 'paid').first()
  const code: string | null | undefined = order?.pickupCode
  const total: number | null | undefined = order?.total
  // @ts-expect-error the added column keeps its own type
  const wrong: number | undefined = order?.pickupCode
  void code
  void total
  void wrong
}

interface Base {
  name: 'Order'
  belongsTo: ['Customer']
  traits: { useUuid: true, useTimestamps: true }
  attributes: { status: { fillable: true }, total: { fillable: true } }
}
interface Extension {
  belongsTo: ['Store']
  traits: { useUuid: false }
  attributes: { storeId: { fillable: false }, total: { fillable: false } }
}
type Merged = ExtendedDefinition<Base, Extension>

export type ExtendedDefinitionCases = [
  // Attributes: the base's kept, new ones added, a named one replaced.
  Expect<Equal<keyof Merged['attributes'], 'status' | 'total' | 'storeId'>>,
  Expect<Equal<Merged['attributes']['total'], { fillable: false }>>,
  Expect<Equal<Merged['attributes']['status'], { fillable: true }>>,
  // Relations union; traits merge key by key, the extension winning.
  Expect<Equal<Merged['belongsTo'], Array<'Customer' | 'Store'>>>,
  Expect<Equal<Merged['traits']['useUuid'], false>>,
  Expect<Equal<Merged['traits']['useTimestamps'], true>>,
  // What the extension leaves out is inherited unchanged.
  Expect<Equal<Merged['name'], 'Order'>>,
  Expect<Equal<ExtendedDefinition<Base, { table: 'orders' }>['attributes'], Base['attributes']>>,
]

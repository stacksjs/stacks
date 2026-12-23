/**
 * A field that holds a fraction needs a column that does.
 *
 * A `schema.number()` rule becomes an INTEGER column. SQLite stores 9.5 in one
 * anyway, so nothing showed there, while Postgres and MySQL round it: a 9.5%
 * tax rate charged 10%, and a delivery stop's coordinates lost their decimals.
 * The model says which fields are fractions, by the values its factory makes.
 */
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import { faker } from '@stacksjs/faker'
import { buildMigrationPlan, loadModels } from 'bun-query-builder'

const root = join(import.meta.dir, '../../storage/framework/defaults/app/Models')

test('no default model stores a fraction in a whole-number column', async () => {
  const directories = [root, ...readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => join(root, entry.name))]
  const rounded = new Set<string>()
  const fractions = new Set<string>()

  for (const modelsDir of directories) {
    const models = await loadModels({ modelsDir })
    const { tables } = buildMigrationPlan(models, { dialect: 'postgres' })
    for (const [name, model] of Object.entries(models) as [string, any][]) {
      const columns = tables.find(table => table.table === model.table)?.columns ?? []
      for (const [attribute, definition] of Object.entries(model.attributes ?? {}) as [string, any][]) {
        const column = columns.find(({ name }) => name === attribute.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`))
        if (!column || typeof definition.factory !== 'function')
          continue
        const made = Array.from({ length: 25 }, () => definition.factory(faker, {}))
        if (!made.some(value => typeof value === 'number' && !Number.isInteger(value)))
          continue
        fractions.add(`${name}.${attribute}`)
        if (column.type === 'integer' || column.type === 'bigint')
          rounded.add(`${name}.${attribute}`)
      }
    }
  }

  expect([...rounded]).toEqual([])
  // The rates and coordinates are all found, so an empty list means something.
  expect([...fractions]).toEqual(expect.arrayContaining(['TaxRate.rate', 'CartItem.taxRate', 'Campaign.openRate', 'DeliveryStop.latitude', 'Order.deliveryLatitude', 'Courier.longitude']))
})

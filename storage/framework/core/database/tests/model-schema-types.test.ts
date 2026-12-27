// Compile-time checks for zero-codegen ModelSchema derivation from defineModel().
// Checked by `bun run typecheck:type-tests` via `storage/framework/tsconfig.type-tests.json`.

import type { ModelDatabaseTables, ModelRawDbRow } from '@stacksjs/orm'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'
import { describe, expect, test } from 'bun:test'

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false
function assertType<T extends true>(_value?: T): void {}

const Invoice = defineModel({
  name: 'Invoice',
  table: 'invoices',
  traits: {
    useUuid: true,
    useTimestamps: true,
    useSoftDeletes: true,
  },
  belongsTo: ['Customer', { model: 'User', foreignKey: 'created_by' }],
  attributes: {
    displayTitle: { fillable: true, validation: { rule: schema.string() } },
    amountCents: { fillable: true, validation: { rule: schema.number() } },
    isPaid: { fillable: true, validation: { rule: schema.boolean() } },
    status: { fillable: true, validation: { rule: schema.enum(['draft', 'sent', 'paid'] as const) } },
    paidAt: {
      fillable: true,
      required: false,
      validation: { rule: schema.string() },
      factory: (): null => null,
    },
  },
})

type SqliteRow = ModelRawDbRow<typeof Invoice, 'sqlite'>
type PostgresRow = ModelRawDbRow<typeof Invoice, 'postgres'>
type Tables = ModelDatabaseTables<{ Invoice: typeof Invoice }, 'sqlite'>

describe('zero-codegen ModelRawDbRow and ModelDatabaseTables', () => {
  test('derives snake_case columns, enum literals, dialect booleans, FKs, and null-factory validators', () => {
    assertType<Same<SqliteRow['id'], number>>(true)
    assertType<Same<SqliteRow['uuid'], string>>(true)
    assertType<Same<SqliteRow['created_at'], string>>(true)
    assertType<Same<SqliteRow['updated_at'], string | null>>(true)
    assertType<Same<SqliteRow['deleted_at'], string | null>>(true)
    assertType<Same<SqliteRow['customer_id'], number>>(true)
    assertType<Same<SqliteRow['created_by'], number>>(true)
    assertType<Same<SqliteRow['display_title'], string>>(true)
    assertType<Same<SqliteRow['amount_cents'], number>>(true)
    assertType<Same<SqliteRow['is_paid'], number>>(true)
    assertType<Same<PostgresRow['is_paid'], boolean>>(true)
    assertType<Same<SqliteRow['status'], 'draft' | 'sent' | 'paid'>>(true)
    // A null-returning factory must not shadow the validation rule type.
    assertType<Same<SqliteRow['paid_at'], string | null>>(true)
    // Raw SQL rows expose snake_case column names only (never camelCase aliases).
    assertType<Same<Extract<keyof SqliteRow, 'displayTitle'>, never>>(true)
    assertType<Same<keyof Tables, 'invoices'>>(true)

    expect(true).toBe(true)
  })
})

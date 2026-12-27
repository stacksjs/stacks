// Compile-time checks for narrowed Schema & Blueprint types.

import { Blueprint, Schema } from '@stacksjs/database'

export async function validSchemaAndBlueprint(): Promise<void> {
  const bp = new Blueprint('posts', 'create')
  bp.id()
  bp.foreignId('user_id').constrained('users', 'id').onDelete('cascade').onUpdate('RESTRICT')
  bp.foreign(['user_id'] as const).references(['id'] as const).on('users').onDelete('set null')
  bp.index(['user_id', 'created_at'] as const)

  await Schema.hasTable('users')
  await Schema.hasColumn('users', 'email')
  await Schema.hasColumns('users', ['email', 'name'] as const)
}

export function invalidForeignKeyActions(): void {
  const bp = new Blueprint('posts', 'create')
  // @ts-expect-error typo in referential action rejected at compile time
  bp.foreignId('user_id').constrained('users').onDelete('casacde')
  // @ts-expect-error typo in referential action rejected at compile time
  bp.foreign('user_id').references('id').on('users').onUpdate('drop')
}

// Compile-time checks for narrowed database connection names derived from `config/database.ts`.

import type { DatabaseConnectionName } from '@stacksjs/database'
import { db, Schema } from '@stacksjs/database'

export function validDatabaseConnections(): void {
  const valid: DatabaseConnectionName = 'sqlite'
  void valid
  void db.connection('sqlite')
  void db.connection('mysql')
  void db.connection('postgres')
  void Schema.connection('sqlite')
}

export function invalidDatabaseConnections(): void {
  // @ts-expect-error unknown database connection rejected at compile time
  void db.connection('nonexistent_db')

  // @ts-expect-error unknown database connection rejected on Schema.connection
  void Schema.connection('nonexistent_db')
}

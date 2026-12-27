import type { DatabaseDriverName, DatabaseEnvProxy, getConnectionDefaults } from '../src/defaults'
import type { DynamoClient } from '../src/drivers/dynamodb'
import type { MaintenanceClient, resolveConnectionTarget } from '../src/ensure-database'
import type { RenameSqlRunner } from '../src/framework-renames'
import type { SqlRunner } from '../src/migration-ledger'
import type { AlignSqlRunner } from '../src/schema-align'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false
type IsAny<T> = 0 extends (1 & T) ? true : false

// Connection defaults and target resolution accept typed DatabaseEnvProxy without any
type _DefaultsDriver = Expect<Equal<Parameters<typeof getConnectionDefaults>[0], DatabaseDriverName>>
type _DefaultsEnv = Expect<Equal<Parameters<typeof getConnectionDefaults>[1], DatabaseEnvProxy | undefined>>
type _TargetEnv = Expect<Equal<Parameters<typeof resolveConnectionTarget>[0], DatabaseEnvProxy | undefined>>
type _MaintenanceUnsafe = Expect<Equal<ReturnType<MaintenanceClient['unsafe']>, unknown>>
type _MaintenanceClose = Expect<Equal<ReturnType<MaintenanceClient['close']>, unknown>>

// SQL runners return Promise<unknown[]> instead of Promise<any[]>
type _RenameRunner = Expect<Equal<ReturnType<RenameSqlRunner>, Promise<unknown[]>>>
type _LedgerRunner = Expect<Equal<ReturnType<SqlRunner>, Promise<unknown[]>>>
type _AlignRunner = Expect<Equal<ReturnType<AlignSqlRunner>, Promise<unknown[]>>>

// DynamoDB entity() and get() default to Record<string, unknown> instead of any
// Called rather than read through ReturnType, which skips the default type argument.
const checkDynamoDefaults = (client: DynamoClient) => {
  const rows = client.entity('User').get()
  const row = client.get('USER#1')
  type _DynamoEntityDefault = Expect<Equal<typeof rows, Promise<Record<string, unknown>[]>>>
  type _DynamoGetDefault = Expect<Equal<typeof row, Promise<Record<string, unknown> | undefined>>>
  type _DynamoGetNotAny = Expect<Equal<IsAny<Awaited<typeof row>>, false>>
  const _checks: [_DynamoEntityDefault, _DynamoGetDefault, _DynamoGetNotAny] = [true, true, true]
  return _checks
}
void checkDynamoDefaults

type _All = [
  _DefaultsDriver,
  _DefaultsEnv,
  _TargetEnv,
  _MaintenanceUnsafe,
  _MaintenanceClose,
  _RenameRunner,
  _LedgerRunner,
  _AlignRunner,
]
export type { _All }

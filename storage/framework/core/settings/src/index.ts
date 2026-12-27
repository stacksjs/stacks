/**
 * Augmentation target mapping registered settings group names to their typed
 * value shapes (zero codegen). Augment via `declare module '@stacksjs/settings'`
 * so `Settings.get('mail', 'from')`, `Settings.all('mail')`, `Settings.set(...)`,
 * and `Settings.forget(...)` infer exact value types and reject unknown keys.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface SettingsRegistry {}

export {
  decryptSettingPayload,
  encryptSettingPayload,
  isEncryptedPayload,
  REDACTED_VALUE,
} from './crypto'

export {
  defineSettings,
  Settings,
  SettingsManager,
} from './settings'

export {
  DatabaseSettingsStore,
  MemorySettingsStore,
} from './stores'

export type {
  DatabaseSettingsStoreOptions,
  SqliteDatabaseLike,
} from './stores'

export {
  SettingsEncryptionError,
  SettingsError,
  SettingsValidationError,
} from './types'

export type {
  DefineSettingsOptions,
  InferSettingsValues,
  KnownSettingsGroup,
  SettingFieldKind,
  SettingFieldSchema,
  SettingsCache,
  SettingsCustomSchema,
  SettingsDefinition,
  SettingsEventDispatcher,
  SettingsFieldMap,
  SettingsGroupValues,
  SettingsReadOptions,
  SettingsRecord,
  SettingsSchemaInput,
  SettingsSqlDialect,
  SettingsSqlExecutor,
  SettingsStore,
  SettingsUpdateEvent,
  SettingsUpdateListener,
  SettingsWriteOptions,
} from './types'

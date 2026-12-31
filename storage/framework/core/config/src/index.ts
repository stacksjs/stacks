// IMPORTANT: do NOT re-add `export * as config from './config'` here.
// That line creates a module-namespace object named `config` whose
// properties are non-configurable per the ESM spec (namespaces are sealed).
// Because `export *` is also exporting the real `config` proxy from
// `./config`, the namespace object would shadow the proxy under the
// `config` name — and consumers that did `import { config }` would get
// the sealed namespace, not the live proxy. The visible symptom: every
// `config.X` read returns whatever value the proxy's get trap produced
// the *first* time (typically defaults), and later mutations from
// `overridesReady` are silently ignored.
export * from './config'
export type { ConfigDotPath, ConfigPathValue, KnownConfigPath } from './typed-getters'
export { deriveProjectDefaults, FRAMEWORK_DEFAULTS, type DerivedProjectDefaults } from './defaults'
export { configSource, describeConfigSource, registerBundledConfig, settledConfigSource, userConfigFileNames, type BundledConfig, type ConfigSource } from './sources'
export { validateConfig, reportConfigIssues, type ConfigValidationIssue } from './validators'
/**
 * Augmentation target: feature flags an application defines for itself.
 *
 * Declared in the package entry so `declare module '@stacksjs/config'` merges
 * directly into the same interface read by `FeatureFlag` and `feature()`.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface AppFeatureFlags {}

export { feature, enableFeature, disableFeature, resetFeature, listFeatures, type FeatureFlag, type StacksFeature } from './features'
export { packageComponentRoots, packageJobRoots, packageMigrationRoots, packageModelRoots, packageViewRoots, type PackageResourceOptions, type PackageResourceRoot } from './discovered-resources'
export { DEFAULT_VIEW_ROUTE_BUNDLES, DEFAULT_VIEW_TEMPLATES, DEFAULT_VIEWS_ALWAYS, resolveViewPatterns, withheldDefaultViews, type DefaultViewsSetting, type ViewPatternResolution } from './views'
export {
  createRequestContext,
  enterRequestScope,
  installRequestContext,
  installRequestScope,
  parseCookieHeader,
  scopedRequestSnapshot,
  scopeStxServeContext,
  setScopedStxContext,
  useRequestEvent,
  type RequestContextSnapshot,
  type SiteSnapshot,
  type StacksRequestContext,
  type StxAuthContext,
  type StxRequestContext,
} from './request-context'
export { clearShownFormFlash, expiredFormFlashCookie, flashableField, flashableInput, FORM_FLASH_COOKIE, FORM_FLASH_MAX_BYTES, FORM_FLASH_SECONDS, formFlashCookie, openFormFlash, sealFormFlash, type FormFlash } from './form-flash'
export {
  clearConfigCache,
  defaultConfigCachePath,
  hasConfigCache,
  readConfigCache,
  serializeConfigSnapshot,
  writeConfigCache,
  type ConfigCacheWriteResult,
} from './config-cache'
export * from './capabilities'
export { COMPLIANCE_PROFILES, complianceDefault, complianceProfile, type ComplianceDefaults, type ComplianceStandard, deployedComplianceProfile, isDeployedEnvironment, isLocalHost, securityHeadersDisabled } from './compliance'
export { CMS_PREFIXABLE_TABLES, CMS_SUBSYSTEMS, cmsModelEnabled, cmsSubsystem, cmsSubsystems, cmsTable, cmsTablePrefix, type CmsSubsystem, type CmsTableName } from './cms'

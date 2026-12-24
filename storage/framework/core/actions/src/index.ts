/*
 * Supply the action runner.
 *
 * Running an action by name is this package's job, but the queue (a job that
 * names an action), the scheduler (`Schedule.action`) and the DNS package (the
 * domain shims) all need to ask for it, and this package imports all three.
 * Importing it back closed a cycle every time. They ask through
 * `@stacksjs/action-runner` now, and this is the answer - registered by the
 * act of importing the action layer at all.
 */
import { setActionRunner } from '@stacksjs/action-runner'
import { runAction } from './helpers'

setActionRunner((action, options) => runAction(action as Parameters<typeof runAction>[0], options))

/**
 * Augmentation target: the actions this application can run.
 *
 * Declared in the package entry so `declare module '@stacksjs/actions'` merges
 * reliably into `RunnableActionName` and `runAction()`.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface RunnableActions {}

export * from './action'
export { processSingleton } from './singleton'
export { add as runAdd } from './add'
// The write side of the markdown blog (content/blog/*.md), used by the
// dashboard's blog actions. The read/render side lives in ./blog and stays out
// of this barrel because it lazy-loads BunPress.
export {
  type BlogPost,
  BlogAdminError,
  type BlogPostInput,
  deleteBlogPost,
  getBlogPost,
  listBlogPosts,
  saveBlogPost,
  slugify as blogSlugify,
} from './blog-admin'
export { commit as runCommit } from './commit'
export * from './dev'

export * from './generate'
export * from './helpers'
// Library packages built out of resources/functions and resources/components.
// The config-level surface only — `./library/build` and `./library/publish`
// stay out so importing this barrel never pulls the stx compiler.
export * from './library'
// Code-style actions, exported so commands import + call them directly
// (`import { lintProject, lintFix } from '@stacksjs/actions'`) instead of
// spawning a deep dist path. Exported from ./lint/lint — the pure module — so
// importing the barrel never pulls the process-exiting ./lint/index script.
export { formatProject, lintFix, lintProject } from './lint/lint'
// Release helpers the release commands call in-process: the GitHub release a
// pushed tag gets, and the Pantry-managed tools behind `build:ios`.
export { describeGitHubRelease, isPrereleaseVersion, parseGitHubRemote, publishGitHubRelease, publishVersionRelease } from './github-release'
export type { GitHubReleaseResult, PublishGitHubReleaseOptions } from './github-release'
export { validateReleaseEvidencePlan, verifyReleaseEvidence } from './release-evidence'
export { reviewOsWorkflows } from './reviewos-workflows'
export type { ReviewOsWorkflowOptions, ReviewOsWorkflowRun, ReviewOsWorkflowArtifact } from './reviewos-workflows'
export { evaluateReviewOsEvidence, inspectReviewOsEvidence } from './reviewos-evidence'
export type { ReviewOsEvidencePlan } from './reviewos-evidence'
export type { ReleaseEvidenceOptions, ReleaseEvidencePlan, ReleaseEvidenceReceipt, ReleaseSource } from './release-evidence'
export { assertPublicationAllowed, PUBLICATION_CHECK_SCRIPT, publicationChannels } from './publication-preflight'
export type { PublicationChannel } from './publication-preflight'
export { DEFAULT_IOS_DEPENDENCIES, IosToolchainError, loadIosDependencies, pantryExecutable, pantryInstallArgs, resolveXcodegen, XCODE_NOTE, xcodeDeveloperDir } from './build/ios-toolchain'
export type { PantryTool } from './build/ios-toolchain'
export { craftSupportsAudio, craftSupportsMaps, craftSupportsMedia, craftSupportsNotifications, craftSupportsUpdater, craftSupportsWebkit, macosAgentActionFiles, macosAgentDevFiles, macosAgentDevManifest, macosAgentEntry, macosAgentRouteFiles, prepareMacosAgent, prepareMacosNative } from './build/macos-native'
export { ANDROID_SHELL_GITIGNORE, findAppOwnedNativeHostSources, writeAndroidShellSupport } from './build/android-shell'
export { FORBIDDEN_NATIVE_ASSET_PATTERN, RESERVED_NATIVE_ASSET_NAMES, isAllowedNativeAssetPath, resolveNativeAssets, stageNativeAssets, validateNativeAssets } from './build/native-assets'
export type { NativeAssetEntry, StageNativeAssetsOptions } from './build/native-assets'
export { ALL_NATIVE_BUILD_TARGETS, buildNativeApplication, computeNativeReceiptSha256, formatNativeBuildSummary, parseNativeBuildTargets, readNativeBuildReceipt, verifyNativeBuildReceipt, verifyOfflineNativeBundle, writeNativeBuildReceipt } from './build/native-app'
export type { BuildNativeApplicationOptions, CraftAndroidBuilderAdapter, CraftIosBuilderAdapter, NativeAppBuildReceipt, NativeBuildTarget, NativeTargetBuildResult, OfflineBundleNode, OfflineNativeVerificationResult, VerifyOfflineNativeBundleOptions } from './build/native-app'
export type { PreparedMacosNative } from './build/macos-native'
// stx conformance checks behind `buddy lint --stx`. Pure - returns a report
// and never exits, so the command owns rendering and the exit code.
export { DEFAULT_STX_LINT_CONFIG, loadStxLintConfig, runStxLint } from './lint/stx-gate'
export type { StxLintConfig, StxLintReport, StxLintResult } from './lint/stx-gate'
// File-level drift between the vendored framework defaults and the installed
// package. Exported from ./upgrade/package-project — the pure module — so
// importing this barrel never pulls ./upgrade/index, which runs an upgrade on
// import. The cheap version-level check lives in @stacksjs/path, because the
// boot path consults it and cannot depend on this package.
export { measureDefaultsDrift, summarizeStructureChanges } from './upgrade/package-project'
export { describeDanglingRouteActions, findDanglingRouteActions } from './upgrade/route-actions'
export type { RouteActionReference } from './upgrade/route-actions'
export type { ProjectStructureChange } from './upgrade/package-project'
export * from './setup'

// makeFactory,
export {
  createComponent,
  createDatabase,
  createFactory,
  createFunction,
  createLanguage,
  createMiddleware,
  createMigration,
  createModel,
  createMail,
  createNotification,
  createPage,
  isDryRunActive,
  makeAction,
  makeCertificate,
  makeComponent,
  makeDatabase,
  makeFunction,
  makeLanguage,
  makeMail,
  makeNotification,
  makePage,
  makeQueueTable,
  makeStack,
  make as runMake,
  setDryRun,
} from './make'

export { discoverPackages, ensureDiscoveredPackages } from './discover-packages'
export { parseFields, scaffoldCrud, buildCrudMigrationSql } from './scaffold-crud'
export type { CrudField, CrudSqlDialect } from './scaffold-crud'
export {
  modelTableName,
  parseScaffoldName,
  pluralizeWord,
  renderStubTemplate,
  resolveScaffoldPath,
  validateDomainName,
} from './scaffold-utils'
export { ScaffoldExistsError } from './scaffold-write'
export type { ParsedScaffoldName, ParseScaffoldNameOptions } from './scaffold-utils'
export { generateProjectKeys } from './key-generate'
export type { GenerateProjectKeysOptions, GenerateProjectKeysResult } from './key-generate'
export { installStack, uninstallStack, listStacks } from './stacks'
export type { DiscoveredPackagesManifest, PackageStacksMeta } from './discover-packages'
export { makeJob } from './make-job'
export { makeCommand } from './make-command'
export { makePolicy, registerPolicyInGatesContent } from './make-policy'
export { makeResource } from './make-resource'
export { resolveStxSource } from './stx-source'
export type { ResolveStxSourceOptions, StxSource } from './stx-source'

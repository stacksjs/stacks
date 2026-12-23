import type { BunFile } from 'bun'
import type { Ports } from './ports'

type ArrayBufferView = NodeJS.TypedArray | DataView

export type { ErrorLike, SpawnOptions, Subprocess, SyncSubprocess } from 'bun'
export type Readable =
  | 'pipe'
  | 'inherit'
  | 'ignore'
  | null // equivalent to 'ignore'
  | undefined // to use default
  | BunFile
  | ArrayBufferView
  | number

export type Writable =
  | 'pipe'
  | 'inherit'
  | 'ignore'
  | null // equivalent to 'ignore'
  | undefined // to use default
  | BunFile
  | ArrayBufferView
  | number
  | ReadableStream
  | Blob
  | Response
  | Request

export type In = Readable
export type Out = Writable
// export type Err = Writable // TODO: find a workaround for this to not clash with our other Err export

/**
 * The file descriptor for the standard input. It may be:
 *
 * - `"ignore"`, `null`, `undefined`: The process will have no standard input
 * - `"pipe"`: The process will have a new {@link FileSink} for standard input
 * - `"inherit"`: The process will inherit the standard input of the current process
 * - `ArrayBufferView`, `Blob`: The process will read from the buffer
 * - `number`: The process will read from the file descriptor
 *
 * @default "ignore"
 */
export type stdin = 'ignore' | 'inherit' | 'pipe' | ArrayBufferView | number | null | undefined

/**
 * The file descriptor for the standard output. It may be:
 *
 * - `"pipe"`, `undefined`: The process will have a {@link ReadableStream} for standard output/error
 * - `"ignore"`, `null`: The process will have no standard output/error
 * - `"inherit"`: The process will inherit the standard output/error of the current process
 * - `ArrayBufferView`: The process write to the preallocated buffer. Not implemented.
 * - `number`: The process will write to the file descriptor
 *
 * @default "pipe"
 */
export type stdout = 'ignore' | 'inherit' | 'pipe' | ArrayBufferView | number

/**
 * The file descriptor for the standard error. It may be:
 *
 * - `"pipe"`, `undefined`: The process will have a {@link ReadableStream} for standard output/error
 * - `"ignore"`, `null`: The process will have no standard output/error
 * - `"inherit"`: The process will inherit the standard output/error of the current process
 * - `ArrayBufferView`: The process write to the preallocated buffer. Not implemented.
 * - `number`: The process will write to the file descriptor
 *
 * @default "inherit" for `spawn`
 * "pipe" for `spawnSync`
 */
export type stderr = 'ignore' | 'inherit' | 'pipe' | ArrayBufferView | number

export interface OutroOptions extends CliOptions {
  type?: 'success' | 'error' | 'warning' | 'info'
  startTime?: number
  useSeconds?: boolean
  quiet?: boolean
  message?: string
}

export interface IntroOptions {
  /**
   * @default true
   */
  showPerformance?: boolean

  /**
   * @default false
   */
  quiet: boolean
}

// type SpinnerOptions = Ora

export type CliOptionsKeys = keyof CliOptions

/**
 * The options to pass to the CLI.
 */
export interface CliOptions {
  /** Forward parent-only SIGINT/SIGTERM to this awaited child; the caller owns
   * its shutdown policy. Listeners are removed when the child exits. */
  forwardSignals?: boolean

  /**
   * The command explains its own failure, as a compiler or a test runner does.
   * A non-zero exit is then an ordinary answer: it comes back as an `Err`
   * without being printed again or recorded as an application error.
   *
   * @default false
   */
  childReportsFailure?: boolean

  /**
   * **Throw On A Non-Zero Exit**
   *
   * `execSync` returns the child's stdout and, historically, nothing else: the
   * exit code was never read, and the `onExit` handler it passes to
   * `Bun.spawnSync` only logs at debug and explicitly cannot propagate an
   * exception. A command that failed was therefore indistinguishable from one
   * that succeeded and printed nothing.
   *
   * That is how `bump.ts` could run `git commit`, `git tag` and two `git push`
   * calls, have any of them rejected, and still report a successful release.
   *
   * Defaults to false so the existing call sites keep their current behaviour;
   * set it wherever a silent failure would be worse than a loud one.
   *
   * @default false
   */
  throwOnError?: boolean

  /**
   * **Verbose Output**
   *
   * When your application is in "verbose"-mode, a different level of,
   * information like useful outputs for debugging reasons, will be
   * shown. When disabled, it defaults to the "normal experience."
   *
   * @default false
   */
  verbose?: boolean

  /**
   * **Silent Mode**
   *
   * When you are using "silent"-mode, the CLI will not output anything
   * to the console. This is useful when you want to run the CLI in
   * the background.
   *
   * @default false
   */
  silent?: boolean

  /**
   * **Quiet Mode**
   *
   * When you are using "quiet"-mode, the CLI will output minimally
   * to the console.
   *
   * @default false
   */
  quiet?: boolean

  /**
   * **Current Work Directory**
   *
   * Based on the `cwd` value, that's where the command...
   *
   * @default projectPath()
   */
  cwd?: string

  stdio?: [In, Out, Out]

  /**
   * **stdio**
   *
   * The `stdio` option lets you configure the standard I/O of the spawned process.
   *
   */
  // stdio?: [SpawnOptions.Writable, SpawnOptions.Readable, SpawnOptions.Readable]

  /**
   * @default 'pipe'
   */
  stdin?: stdin

  /**
   * @default 'pipe'
   */
  stdout?: stdout

  /**
   * @default 'inherit'
   */
  stderr?: stderr

  env?: Record<string, string | undefined>

  /**
   * Runs the action in interactive/detached mode.
   * @default false
   */
  background?: boolean

  timeoutMs?: number

  startTime?: number

  /**
   * Include the localhost URL in the output.
   * @default false
   */
  withLocalhost?: boolean

  input?: string | ArrayBufferView | ReadableStream | Blob | Response | Request

  project?: string // TODO: can create an action that automates creating a type for this
}

export type CliConfig = CliOptions

// export type { Ora as SpinnerOptions } from 'ora'

// the `domains` option is only available for the `deploy` command
// the `count` option is only available for the `seed` command
export type ActionOption = 'types' | 'domains' | 'count'

/**
 * The options to pass to the Action.
 */
export type ActionOptions = {
  types?: boolean
  domains?: boolean
  count?: number
  dryRun?: boolean // used in buddy release
  /** The job or record an action targets, used by `queue:retry` / `queue:inspect`. */
  id?: string | number
  /** The job class an action targets, used by `queue:unlock` / `queue:unquarantine`. */
  name?: string
  /** A unique job's lock key, used by `queue:unlock`. */
  key?: string
  /**
   * Become the action instead of waiting on it: the calling process is
   * replaced by the action's, where the platform allows. For a command whose
   * whole job is one long-running server, so the CLI that started it does not
   * sit in memory beside it for as long as it runs.
   */
  replaceProcess?: boolean
} & CliOptions &
DomainsOptions

export type BuildOption =
  | 'components'
  | 'webComponents'
  | 'elements'
  | 'functions'
  | 'libs'
  | 'desktop'
  | 'tray'
  | 'mobile'
  | 'android'
  | 'ios'
  | 'native'
  | 'docs'
  | 'views'
  /** `--pages`, an alias for `--views`. */
  | 'pages'
  | 'stacks'
  | 'all'
  | 'buddy'
  | 'server'
  | 'pages'
export type BuildOptions = {
  [key in BuildOption]: boolean
} & CliOptions

/**
 * `build:dmg`, which names and signs a bundle rather than only choosing what
 * to build.
 *
 * Each of these also has a `DESKTOP_*` environment variable and the flag wins;
 * the resolution chain is `resolveDmgPackaging` in `@stacksjs/desktop-build`.
 * It mirrors `desktop:apple`, the Mac App Store command, which has taken flags
 * for the same values all along.
 */
export type DmgOptions = {
  appName?: string
  appVersion?: string
  bundleId?: string
  signingIdentity?: string
  notaryProfile?: string
  notarize?: boolean
  apiKeyId?: string
  apiIssuerId?: string
  apiKeyPath?: string
  volumeName?: string
} & BuildOptions

export type AddOption = 'table' | 'calendar' | 'all'
export type AddOptions = {
  [key in AddOption]?: boolean
} & CliOptions

export type CreateStringOption = 'name'
export type CreateBooleanOption = 'minimal'
export type CreateOptions = {
  [key in CreateBooleanOption]: boolean
} & {
  [key in CreateStringOption]: string
} & CliOptions

export type DevOption =
  | 'components'
  | 'docs'
  | 'frontend'
  | 'api'
  | 'desktop'
  | 'tray'
  | 'ios'
  | 'android'
  | 'mobile'
  | 'native'
  | 'all'
  | 'email'
  | 'system-tray'
  /** The camel spelling the parser also supplies, read alongside the kebab. */
  | 'systemTray'
  /** `buddy dev --admin` / `buddy dev admin`, which the handler dispatches on. */
  | 'admin'
  /** Legacy alias for `--admin` (`buddy dev --dashboard`). */
  | 'dashboard'
  /** `--detach`: let the dev servers outlive the process that started them. */
  | 'detach'
  /** `--no-schedule` arrives as `schedule: false`: do not run the scheduler beside the servers. */
  | 'schedule'
  | 'interactive'
  | 'browser'
  | 'site'
  | 'verbose'
  | 'with-localhost'
  | 'withLocalhost'
  /** `--no-proxy` arrives as `proxy: false`: skip rpx HTTPS reverse proxy. */
  | 'proxy'
/**
 * The flags `buddy dev` accepts.
 *
 * Optional, like every CLI flag: the parsed object carries only what was
 * typed. Declared required, no real options object satisfied it, so the
 * handler read its own flags through casts.
 */
export type DevOptions = {
  [key in DevOption]?: boolean
} & {
  port?: string | number
} & CliOptions

export type GeneratorOption =
  | 'types'
  | 'entries'
  | 'webTypes'
  | 'customData'
  | 'ideHelpers'
  | 'componentMeta'
  | 'coreSymlink'
  | 'openApiSpec'
  | 'pantryConfig'
  /** `buddy generate --pantry` (-r): regenerate deps.yaml. */
  | 'pantry'
  | 'openapi'
  | 'modelFiles'
  | 'images'
export type GeneratorOptions = {
  [key in GeneratorOption]?: boolean
} & CliOptions

export type LintOption = 'fix'
export type LintOptions = {
  [key in LintOption]: boolean
} & { maxWarnings?: string | number, 'max-warnings'?: string | number } & CliOptions

export type MakeStringOption = 'name' | 'chat' | 'sms' | 'env' | 'create' | 'table'
export type MakeBooleanOption =
  /** Overwrite the files that are already there. */
  | 'force'
  /** The kebab spelling the parser also supplies, read alongside `dryRun`. */
  | 'dry-run'
  /** `make:policy --register`, which adds the policy to app/Gates.ts. */
  | 'register'
  /** `make:migration --ts` / `--schema` / `--sql`: override migration file format. */
  | 'ts'
  | 'schema'
  | 'sql'
  /** Kebab spellings read alongside `withValidation` / `withAuth`. */
  | 'with-validation'
  | 'with-auth'
  | 'component'
  | 'page'
  | 'function'
  | 'language'
  | 'database'
  | 'migration'
  | 'model'
  | 'notification'
  | 'stack'
  | 'middleware'
  | 'dryRun'
  | 'withValidation'
  | 'withAuth'
/**
 * The flags `buddy make:*` accepts.
 *
 * Every key optional, because that is what a CLI flag is: the parsed object
 * carries only what the user typed. Declared as required, no real options
 * object ever satisfied it, so `make.ts` reached for `(options).dryRun`
 * and handed `options` to every make* function - which also meant a
 * flag that is genuinely absent read as `boolean` rather than `undefined`.
 */
export type MakeOptions = {
  [key in MakeBooleanOption]?: boolean
} & {
  [key in MakeStringOption]?: string
} & CliOptions

export type UpgradeBoolean = 'framework' | 'dependencies' | 'bun' | 'shell' | 'binary' | 'all' | 'force' | 'canary' | 'stable' | 'noPostinstall' | 'postinstall' | 'allowDowngrade' | 'dryRun'

export type UpgradeString = 'version' | 'from'

export type UpgradeOptions = {
  [key in UpgradeBoolean]?: boolean
} & {
  [key in UpgradeString]?: string
} & CliOptions

export type ExamplesString = 'version'
export type ExamplesBoolean = 'components' | 'webComponents' | 'elements' | 'all' | 'force'
export type ExamplesOption = ExamplesString & ExamplesBoolean
export type ExamplesOptions = {
  [key in ExamplesString]: string
} & {
  [key in ExamplesBoolean]: boolean
} & CliOptions
export type TestingOptions = CliOptions & {
  ui?: boolean
  feature?: boolean
  unit?: boolean
}
export type DomainsOptions = CliOptions & {
  domain?: string
  yes?: boolean
  years?: number
  privacy?: boolean
  autoRenew?: boolean
  registrantFirstName?: string
  registrantLastName?: string
  registrantOrganization?: string
  registrantAddress?: string
  registrantCity?: string
  registrantState?: string
  registrantCountry?: string
  registrantZip?: string
  registrantPhone?: string
  registrantEmail?: string
  adminFirstName?: string
  adminLastName?: string
  adminOrganization?: string
  adminAddress?: string
  adminCity?: string
  adminState?: string
  adminCountry?: string
  adminZip?: string
  adminPhone?: string
  adminEmail?: string
  techFirstName?: string
  techLastName?: string
  techOrganization?: string
  techAddress?: string
  techCity?: string
  techState?: string
  techCountry?: string
  techZip?: string
  techPhone?: string
  techEmail?: string
  privacyAdmin?: boolean
  privacyTech?: boolean
  privacyRegistrant?: boolean
  contactType?: string
}

export interface CleanOptions extends CliOptions {
  dryRun?: boolean
  force?: boolean
}

export interface CloudCliOptions extends CliOptions {
  ssh?: boolean
  connect?: boolean
  jumpBox?: boolean
  invalidateCache?: boolean
  paths?: string
  diff?: boolean
  force?: boolean
  yes?: boolean
}
export interface CommitOptions extends CliOptions {}
export interface FreshOptions extends CliOptions {
  dryRun?: boolean
  force?: boolean
  quiet?: boolean
}

export interface InspireOptions extends CliOptions {}
export interface InstallOptions extends CliOptions {
  frozenLockfile?: boolean
  ignoreScripts?: boolean
}

export interface KeyOptions extends CliOptions {}

export interface MigrateOptions extends CliOptions {
  diff?: boolean
}

export interface CliQueueOptions extends CliOptions {
  queue?: string
  id?: string | number
  all?: boolean
  force?: boolean
  connection?: string
}

export interface ReleaseOptions extends CliOptions {
  dryRun?: boolean
  bump?: 'patch' | 'minor' | 'major' | 'prepatch' | 'preminor' | 'premajor' | 'prerelease' | string
  preid?: string
}

export interface ChangelogOptions extends CliOptions {
  dryRun?: boolean
  from?: string
  to?: string
  version?: string
}

export interface ProjectsOptions extends CliOptions {
  list?: boolean
}
export interface PreinstallOptions extends CliOptions {}
export interface PrepublishOptions extends CliOptions {}
export interface PortsOptions extends CliOptions {
  ports?: Partial<Ports>
}

export interface SaasOptions extends CliOptions {}

export interface SearchCommandOptions extends CliOptions {
  model?: string
  settings: boolean
  flush: boolean
}

export interface ScheduleOptions extends CliOptions {}

export interface TinkerOptions extends CliOptions {
  eval?: string | boolean
  print?: string | boolean
  /** `false` with `--no-banner`. cac names a negated flag by its positive key. */
  banner?: boolean
  preload?: string
  /** Speak the frame protocol on stdio. */
  serve?: boolean
  /** Skip booting the app. */
  bare?: boolean
}
export interface TypesOptions extends CliOptions {}

export type LibEntryType = 'web-components' | 'functions' | 'all'

export type { CLI } from '@stacksjs/clapp'

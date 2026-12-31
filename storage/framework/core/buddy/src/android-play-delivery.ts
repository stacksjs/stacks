import type {
  GooglePlayDiagnostic,
  GooglePlayPublisher,
  GooglePlayServiceAccountCredentials,
  PlayBundle,
  PlayLocalizedText,
  PlayReleaseStatus,
  PlayTrackRelease,
} from './google-play'
import type { CommandRunner } from './ios-upload'
import { createHash, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { assertNoUndecryptedEnvValues } from '@stacksjs/env'
import {
  ANDROID_MAX_VERSION_CODE,
  diagnoseGooglePlayError,
  GooglePlayError,
  nextAndroidVersionCode,
} from './google-play'
import { sha256File } from './ios-appstore-delivery'

export type AndroidDeliveryMode = 'plan' | 'apply'

export const PLAY_RELEASE_NOTES_MAX_CHARS = 500

export interface AndroidSigningCredentials {
  /** Existing path to a .jks / .keystore file on disk, or undefined when base64 is given. */
  keystorePath?: string
  /** Base64-encoded upload keystore contents (written to a temporary 0o600 file and disposed). */
  keystoreBase64?: string
  storePassword: string
  keyAlias: string
  keyPassword: string
}

export interface AndroidReleaseArtifacts {
  directory: string
  aab: string
  mapping: string
  receipt: string
  log: string
}

export interface BuildSignedAabOptions {
  projectDirectory: string
  tag: string
  versionName: string
  versionCode: number
  signing: AndroidSigningCredentials
  run?: CommandRunner
  gradleTask?: string
  onStep?: (message: string) => void
  signal?: AbortSignal
}

export interface AndroidAabValidationResult {
  valid: boolean
  aabPath: string
  sha256: string | null
  bytes: number | null
  jarsignerVerified: boolean
  signerFingerprints: { sha256: string[], sha1: string[] }
  manifest: {
    packageName: string | null
    versionName: string | null
    versionCode: number | null
  } | null
  errors: string[]
  warnings: string[]
}

export interface ValidateSignedAndroidAabOptions {
  aab: string
  expectedPackageName: string
  expectedVersionName?: string
  expectedVersionCode?: number
  expectedSignerSha256?: string
  verifyManifest?: boolean
  run?: CommandRunner
  signal?: AbortSignal
}

export type PlayUploadAction = 'uploaded' | 'reused-existing-bundle' | 'reused-receipt' | 'planned' | 'skipped' | 'failed'
export type PlayTrackAction = 'updated' | 'unchanged' | 'would-update' | 'skipped'

export interface SyncGooglePlayTrackEditOptions {
  packageName: string
  versionCode: number
  versionName?: string
  track: string
  status?: PlayReleaseStatus
  userFraction?: number
  releaseName?: string
  releaseNotes?: Record<string, string>
  mode?: AndroidDeliveryMode
  validateOnly?: boolean
  changesNotSentForReview?: boolean
  aabPath?: string
  aabSha256?: string | null
  mappingPath?: string
  deobfuscationType?: 'proguard' | 'nativeCode'
  maxRetries?: number
  retryDelayMs?: number
  sleep?: (ms: number) => Promise<void>
  signal?: AbortSignal
  onStep?: (message: string) => void
}

export interface SyncGooglePlayTrackEditResult {
  mode: AndroidDeliveryMode
  editId: string | null
  attempts: number
  uploadAction: PlayUploadAction
  uploadedBundle: PlayBundle | null
  mappingUploaded: boolean
  track: string
  releaseStatus: PlayReleaseStatus
  trackAction: PlayTrackAction
  validated: boolean
  committed: boolean
  changesNotSentForReview: boolean
  currentTrackVersionCodes: number[]
  nextSuggestedVersionCode: number
  bootstrapDiagnostics: GooglePlayDiagnostic[]
  errors: string[]
  warnings: string[]
}

export interface AndroidDeliverySourceEvidence {
  repository?: string
  commitSha: string | null
  branch: string | null
  tag: string
}

export interface AndroidDeliveryPackageEvidence {
  name: string
  version: string
  sha256?: string
}

export interface AndroidDeliveryTestEvidence {
  passed: boolean
  command?: string
  summary?: string
  evidencePath?: string
  evidenceSha256?: string
}

export type AndroidDeliveryReceiptStatus
  = | 'committed'
    | 'validated'
    | 'planned'
    | 'blocked'
    | 'failed'
    | 'cancelled'

export interface AndroidPlayDeliveryReceipt {
  schemaVersion: '1.0.0'
  generatedAt: string
  mode: AndroidDeliveryMode
  status: AndroidDeliveryReceiptStatus
  source: AndroidDeliverySourceEvidence
  packages: AndroidDeliveryPackageEvidence[]
  tests: AndroidDeliveryTestEvidence | null
  app: {
    packageName: string
    versionName: string
    versionCode: number
    track: string
    releaseStatus: PlayReleaseStatus
  }
  signing: {
    aabValidation: AndroidAabValidationResult | null
    mappingPath: string | null
    mappingSha256: string | null
  }
  upload: {
    status: PlayUploadAction
    aabSha256: string | null
    aabBytes: number | null
    uploadedVersionCode: number | null
    attemptCount: number
    error?: string
  }
  trackEdit: {
    editId: string | null
    validated: boolean
    committed: boolean
    trackAction: PlayTrackAction
    currentTrackVersionCodes: number[]
    nextSuggestedVersionCode: number | null
    changesNotSentForReview: boolean
  } | null
  bootstrapDiagnostics: GooglePlayDiagnostic[]
  errors: string[]
  warnings: string[]
  receiptSha256: string
}

export type AndroidPlayApi = Pick<
  GooglePlayPublisher,
  | 'createEdit'
  | 'listBundles'
  | 'uploadBundle'
  | 'uploadDeobfuscationFile'
  | 'listTracks'
  | 'updateTrack'
  | 'validateEdit'
  | 'commitEdit'
  | 'deleteEdit'
>

export interface DeliverAndroidGooglePlayOptions {
  mode?: AndroidDeliveryMode
  validateOnly?: boolean
  source: AndroidDeliverySourceEvidence
  packages?: readonly AndroidDeliveryPackageEvidence[]
  tests?: AndroidDeliveryTestEvidence | null
  packageName: string
  versionName: string
  versionCode: number
  track?: string
  releaseStatus?: PlayReleaseStatus
  userFraction?: number
  releaseName?: string
  releaseNotes?: Record<string, string>
  changesNotSentForReview?: boolean
  aabPath?: string
  mappingPath?: string
  receiptPath?: string
  expectedSignerSha256?: string
  verifyManifest?: boolean
  api: AndroidPlayApi
  run?: CommandRunner
  maxRetries?: number
  retryDelayMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  signal?: AbortSignal
  onStep?: (message: string) => void
}

const PACKAGE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/
const TRACK_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/
const LOCALE_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/
const ANDROID_TAG_PATTERN = /^v\d+\.\d+\.\d+(?:-build\.\d+|\+\d+)$/
const VALID_RELEASE_STATUSES = new Set<PlayReleaseStatus>(['completed', 'draft', 'halted', 'inProgress'])

function assertNotAborted(signal?: AbortSignal, context = 'Android Google Play delivery'): void {
  if (!signal?.aborted) return

  throw new GooglePlayError({
    code: 'cancelled',
    severity: 'error',
    message: `${context} was cancelled.`,
    remediation: 'Re-run delivery to retry idempotently without duplicating version codes.',
  }, { cause: signal.reason })
}

function isAbortError(error: unknown): boolean {
  if (error instanceof GooglePlayError && error.diagnostic.code === 'cancelled') return true

  if (error instanceof Error) {
    if (error.name === 'AbortError') return true
    if (/\b(?:aborted|cancelled|canceled)\b/i.test(error.message)) return true
  }

  return false
}

async function defaultRunCommand(argv: readonly string[]): Promise<{ code: number, output: string }> {
  const proc = Bun.spawn([...argv], { stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, output: stdout + (stderr ? (stdout ? '\n' : '') + stderr : '') }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object')
    return JSON.stringify(value)
  if (Array.isArray(value))
    return `[${value.map(item => canonicalJson(item)).join(',')}]`

  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`
}

/**
 * Load Android upload-key signing credentials from the environment, supporting
 * both Craft's `CRAFT_ANDROID_KEYSTORE*` and Stacks' encrypted credential keys
 * (`ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`,
 * `ANDROID_KEY_PASSWORD`).
 */
export function androidSigningCredentials(env: Record<string, string | undefined> = process.env): AndroidSigningCredentials | null {
  assertNoUndecryptedEnvValues(env, [
    'CRAFT_ANDROID_KEYSTORE',
    'CRAFT_ANDROID_KEYSTORE_BASE64',
    'CRAFT_ANDROID_KEYSTORE_PASSWORD',
    'CRAFT_ANDROID_KEY_ALIAS',
    'CRAFT_ANDROID_KEY_PASSWORD',
    'ANDROID_KEYSTORE_BASE64',
    'ANDROID_KEYSTORE_PATH',
    'ANDROID_KEYSTORE_PASSWORD',
    'ANDROID_KEY_ALIAS',
    'ANDROID_KEY_PASSWORD',
  ])

  const keystorePath = env.CRAFT_ANDROID_KEYSTORE?.trim() || env.ANDROID_KEYSTORE_PATH?.trim() || undefined
  const keystoreBase64 = env.CRAFT_ANDROID_KEYSTORE_BASE64?.trim() || env.ANDROID_KEYSTORE_BASE64?.trim() || undefined
  const storePassword = env.CRAFT_ANDROID_KEYSTORE_PASSWORD?.trim() || env.ANDROID_KEYSTORE_PASSWORD?.trim() || ''
  const keyAlias = env.CRAFT_ANDROID_KEY_ALIAS?.trim() || env.ANDROID_KEY_ALIAS?.trim() || ''
  const keyPassword = env.CRAFT_ANDROID_KEY_PASSWORD?.trim() || env.ANDROID_KEY_PASSWORD?.trim() || storePassword

  if (!keystorePath && !keystoreBase64 && !storePassword && !keyAlias)
    return null

  if (!keystorePath && !keystoreBase64) {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: 'Android signing credentials require CRAFT_ANDROID_KEYSTORE (path) or ANDROID_KEYSTORE_BASE64.',
      remediation: 'Provide an upload keystore path or base64-encoded keystore alongside its alias and passwords.',
    })
  }

  if (!storePassword || !keyAlias) {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: 'Android signing credentials require both keystore password and key alias.',
      remediation: 'Set CRAFT_ANDROID_KEYSTORE_PASSWORD and CRAFT_ANDROID_KEY_ALIAS (or ANDROID_KEYSTORE_PASSWORD / ANDROID_KEY_ALIAS).',
    })
  }

  return {
    ...(keystorePath ? { keystorePath } : {}),
    ...(keystoreBase64 ? { keystoreBase64 } : {}),
    storePassword,
    keyAlias,
    keyPassword,
  }
}

/**
 * Materialize an Android upload keystore path for a scoped operation.
 * When supplied as base64, writes a private 0o600 temporary file and removes
 * it in `finally` regardless of success, error, or cancellation.
 */
export async function withAndroidKeystoreFile<T>(
  signing: AndroidSigningCredentials,
  fn: (keystorePath: string) => Promise<T>,
): Promise<T> {
  if (signing.keystorePath) {
    if (!existsSync(signing.keystorePath)) {
      throw new GooglePlayError({
        code: 'invalid-input',
        severity: 'error',
        message: `Android keystore file does not exist: ${signing.keystorePath}.`,
        remediation: 'Verify CRAFT_ANDROID_KEYSTORE points to an existing .jks or .keystore file.',
      })
    }

    return fn(signing.keystorePath)
  }

  if (!signing.keystoreBase64) {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: 'Android signing credentials contain neither keystorePath nor keystoreBase64.',
      remediation: 'Set CRAFT_ANDROID_KEYSTORE or ANDROID_KEYSTORE_BASE64.',
    })
  }

  const decoded = Buffer.from(signing.keystoreBase64.replace(/\s+/g, ''), 'base64')
  if (decoded.byteLength === 0) {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: 'ANDROID_KEYSTORE_BASE64 decoded to 0 bytes.',
      remediation: 'Re-encode the upload keystore with base64 and update the secret.',
    })
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'stacks-android-keystore-'))
  const tempKeystore = join(tempDir, 'upload.keystore')

  try {
    writeFileSync(tempKeystore, decoded, { mode: 0o600 })
    return await fn(tempKeystore)
  }
  finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

/**
 * Report every missing prerequisite for Android Google Play delivery before
 * invoking Gradle or the Publisher API.
 */
export function missingForAndroidDelivery(input: {
  packageName?: string
  signing?: AndroidSigningCredentials | null
  playCredentials?: GooglePlayServiceAccountCredentials | null
  hasGradleOrAab: boolean
  hasJarsigner?: boolean
}): string[] {

  const missing: string[] = []
  if (!input.packageName || !PACKAGE_NAME_PATTERN.test(input.packageName.trim()))
    missing.push('android.packageName in config/mobile.ts must be a valid reverse-DNS applicationId (e.g. com.example.app)')
  if (!input.hasGradleOrAab)
    missing.push('Provide an existing signed .aab (--aab) or a Gradle Android project directory')
  if (!input.signing && !input.hasGradleOrAab)
    missing.push('Android upload signing credentials (CRAFT_ANDROID_KEYSTORE / ANDROID_KEYSTORE_BASE64, password, and alias)')
  if (!input.playCredentials)
    missing.push('Google Play service account credentials (GOOGLE_PLAY_SERVICE_ACCOUNT_JSON or GOOGLE_PLAY_SERVICE_ACCOUNT_PATH)')
  if (input.hasJarsigner === false)
    missing.push('JDK jarsigner is required to verify signed Android App Bundles before upload')
  return missing
}

/**
 * Deterministic release artifact paths beside the generated Android project.
 */
export function androidReleaseArtifacts(projectDirectory: string, tag: string): AndroidReleaseArtifacts {
  if (!ANDROID_TAG_PATTERN.test(tag)) {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: `${JSON.stringify(tag)} is not an Android release tag (expected v<version>-build.<n> or v<version>+<versionCode>).`,
      remediation: 'Use a release tag such as v1.2.0-build.42 or v1.2.0+42.',
    })
  }

  const directory = join(resolve(projectDirectory), 'build', 'release')
  return {
    directory,
    aab: join(directory, `${tag}.aab`),
    mapping: join(directory, `${tag}-mapping.txt`),
    receipt: join(directory, `${tag}.play-delivery-receipt.json`),
    log: join(directory, `${tag}.log`),
  }
}

/**
 * Build a signed Android App Bundle (.aab) using Gradle inside a scoped
 * keystore lifecycle (`withAndroidKeystoreFile`), copying the produced bundle
 * and optional R8 mapping file to deterministic release paths.
 */
export async function buildSignedAab(options: BuildSignedAabOptions): Promise<AndroidReleaseArtifacts> {
  assertNotAborted(options.signal, 'Android AAB build')

  if (!options.versionName?.trim()) {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: 'versionName is required to build a signed AAB.',
      remediation: 'Pass a semantic version name such as 1.2.0.',
    })
  }

  if (!Number.isSafeInteger(options.versionCode) || options.versionCode <= 0 || options.versionCode > ANDROID_MAX_VERSION_CODE) {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: `versionCode must be an integer between 1 and ${ANDROID_MAX_VERSION_CODE}, got ${String(options.versionCode)}.`,
      remediation: 'Pass a positive integer Android versionCode.',
    })
  }

  const projectDir = resolve(options.projectDirectory)
  const gradlew = join(projectDir, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew')
  if (!existsSync(gradlew)) {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: `Gradle wrapper not found at ${gradlew}.`,
      remediation: 'Run `buddy build:android --bundle` or generate the Android project before packaging.',
    })
  }

  const run = options.run ?? defaultRunCommand
  const step = options.onStep ?? (() => {})
  const artifacts = androidReleaseArtifacts(projectDir, options.tag)
  mkdirSync(artifacts.directory, { recursive: true })
  writeFileSync(join(artifacts.directory, '.gitignore'), '*\n')

  const task = options.gradleTask ?? ':app:bundleRelease'
  step(`Building signed Android App Bundle ${options.versionName} (${options.versionCode}) via ${task}`)

  const result = await withAndroidKeystoreFile(options.signing, async (keystoreFile) => {
    assertNotAborted(options.signal, 'Android AAB build')
    return run([
      gradlew,
      '-p',
      projectDir,
      task,
      `-PversionName=${options.versionName.trim()}`,
      `-PversionCode=${options.versionCode}`,
      `-Pandroid.injected.signing.store.file=${keystoreFile}`,
      `-Pandroid.injected.signing.store.password=${options.signing.storePassword}`,
      `-Pandroid.injected.signing.key.alias=${options.signing.keyAlias}`,
      `-Pandroid.injected.signing.key.password=${options.signing.keyPassword}`,
    ])
  })

  writeFileSync(artifacts.log, result.output)

  if (result.code !== 0) {
    const summary = result.output.split('\n').map(l => l.trim()).filter(Boolean).slice(-12).join('\n')
    throw new GooglePlayError({
      code: 'api-error',
      severity: 'error',
      message: `Gradle ${task} failed (log: ${artifacts.log}):\n${summary}`,
      remediation: 'Inspect the Gradle log and verify Android SDK, keystore alias, and passwords.',
    })
  }

  const builtAab = join(projectDir, 'app', 'build', 'outputs', 'bundle', 'release', 'app-release.aab')
  if (!existsSync(builtAab)) {
    throw new GooglePlayError({
      code: 'api-error',
      severity: 'error',
      message: `Gradle succeeded but did not produce ${builtAab}.`,
      remediation: 'Verify the Android project outputs app/build/outputs/bundle/release/app-release.aab.',
    })
  }

  copyFileSync(builtAab, artifacts.aab)

  const builtMapping = join(projectDir, 'app', 'build', 'outputs', 'mapping', 'release', 'mapping.txt')
  if (existsSync(builtMapping))
    copyFileSync(builtMapping, artifacts.mapping)

  return artifacts
}

function normalizeFingerprint(raw: string): string {
  return raw.replace(/[^A-Fa-f0-9]/g, '').toUpperCase()
}

function parseJarsignerFingerprints(output: string): { sha256: string[], sha1: string[] } {
  const sha256 = new Set<string>()
  const sha1 = new Set<string>()

  for (const line of output.split('\n')) {
    const m256 = /SHA-?256(?:\s+digest)?:\s*([A-Fa-f0-9:]{64,95})/i.exec(line)
    if (m256?.[1]) sha256.add(normalizeFingerprint(m256[1]))
    const m1 = /SHA-?1(?:\s+digest)?:\s*([A-Fa-f0-9:]{40,59})/i.exec(line)
    if (m1?.[1]) sha1.add(normalizeFingerprint(m1[1]))
  }

  return { sha256: [...sha256], sha1: [...sha1] }
}

function parseAndroidManifestXml(xml: string): { packageName: string | null, versionName: string | null, versionCode: number | null } {
  const pkgMatch = /\bpackage="([^"]+)"/.exec(xml)
  const verNameMatch = /\bandroid:versionName="([^"]+)"/.exec(xml)
  const verCodeMatch = /\bandroid:versionCode="(\d+)"/.exec(xml)
  const parsedCode = verCodeMatch?.[1] ? Number(verCodeMatch[1]) : null
  return {
    packageName: pkgMatch?.[1]?.trim() || null,
    versionName: verNameMatch?.[1]?.trim() || null,
    versionCode: parsedCode !== null && Number.isSafeInteger(parsedCode) ? parsedCode : null,
  }
}

/**
 * Validate a signed Android App Bundle (.aab) before upload:
 * verifies regular non-empty file, SHA-256 digest, `jarsigner -verify -verbose -certs`,
 * optional signer SHA-256 pinning, and optional `bundletool dump manifest`
 * verification of packageName, versionName, and versionCode.
 */
export async function validateSignedAndroidAab(options: ValidateSignedAndroidAabOptions): Promise<AndroidAabValidationResult> {
  assertNotAborted(options.signal, 'Android AAB signing validation')
  const aabPath = options.aab?.trim()
  const expectedPackageName = options.expectedPackageName?.trim()

  if (!aabPath) {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: 'AAB path must be a non-empty string.',
      remediation: 'Provide the path to a signed .aab file.',
    })
  }

  if (!expectedPackageName || !PACKAGE_NAME_PATTERN.test(expectedPackageName)) {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: `Invalid expectedPackageName: ${JSON.stringify(options.expectedPackageName)}.`,
      remediation: 'Use a valid reverse-DNS Android package name (e.g. com.example.app).',
    })
  }

  if (options.expectedVersionCode !== undefined && (!Number.isSafeInteger(options.expectedVersionCode) || options.expectedVersionCode <= 0 || options.expectedVersionCode > ANDROID_MAX_VERSION_CODE)) {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: `Invalid expectedVersionCode: ${String(options.expectedVersionCode)}.`,
      remediation: `Use an integer between 1 and ${ANDROID_MAX_VERSION_CODE}.`,
    })
  }

  const run = options.run ?? defaultRunCommand
  const errors: string[] = []
  const warnings: string[] = []

  if (!existsSync(aabPath)) {
    return {
      valid: false,
      aabPath,
      sha256: null,
      bytes: null,
      jarsignerVerified: false,
      signerFingerprints: { sha256: [], sha1: [] },
      manifest: null,
      errors: [`Signed AAB does not exist at ${aabPath}.`],
      warnings,
    }
  }

  const stat = statSync(aabPath)

  if (!stat.isFile() || stat.size <= 0) {
    return {
      valid: false,
      aabPath,
      sha256: null,
      bytes: stat.isFile() ? stat.size : null,
      jarsignerVerified: false,
      signerFingerprints: { sha256: [], sha1: [] },
      manifest: null,
      errors: [!stat.isFile() ? `AAB path ${aabPath} is not a regular file.` : `AAB file ${aabPath} is empty (0 bytes).`],
      warnings,
    }
  }

  const { sha256, bytes } = sha256File(aabPath)

  assertNotAborted(options.signal, 'Android AAB jarsigner verification')
  const verify = await run(['jarsigner', '-verify', '-verbose', '-certs', aabPath])
  const signerFingerprints = parseJarsignerFingerprints(verify.output)
  const hasUnsigned = /\bjar is unsigned\b/i.test(verify.output)
  const hasVerified = /\bjar verified\b/i.test(verify.output)
  const jarsignerVerified = verify.code === 0 && hasVerified && !hasUnsigned

  if (!jarsignerVerified) {
    errors.push(`AAB signature verification failed for ${aabPath}: ${verify.output.trim() || `exit code ${verify.code}`}.`)
  }
  else {
    if (/\bself-signed\b/i.test(verify.output))
      warnings.push('AAB is signed with a self-signed upload certificate (expected for Play App Signing upload keys).')
    if (/\bcertificate has expired\b|\bhas expired\b/i.test(verify.output))
      errors.push(`AAB signing certificate has expired (${aabPath}).`)
  }

  if (options.expectedSignerSha256) {
    const expectedNorm = normalizeFingerprint(options.expectedSignerSha256)

    if (!signerFingerprints.sha256.includes(expectedNorm)) {
      errors.push(
        signerFingerprints.sha256.length
          ? `AAB signer SHA-256 (${signerFingerprints.sha256.join(', ')}) does not match expected upload certificate ${expectedNorm}.`
          : `Could not confirm expected upload certificate SHA-256 ${expectedNorm} from jarsigner output.`,
      )
    }
  }

  let manifest: AndroidAabValidationResult['manifest'] = null

  if (options.verifyManifest ?? true) {
    assertNotAborted(options.signal, 'Android AAB manifest inspection')
    const dump = await run(['bundletool', 'dump', 'manifest', `--bundle=${aabPath}`])

    if (dump.code !== 0 || !dump.output.includes('<manifest')) {
      errors.push(`Could not inspect AAB manifest with bundletool: ${dump.output.trim() || `exit code ${dump.code}`}.`)
    }
    else {
      manifest = parseAndroidManifestXml(dump.output)
      if (manifest.packageName !== expectedPackageName)
        errors.push(`AAB manifest package (${manifest.packageName ?? 'missing'}) does not match expected ${expectedPackageName}.`)
      if (options.expectedVersionName !== undefined && manifest.versionName !== options.expectedVersionName)
        errors.push(`AAB manifest android:versionName (${manifest.versionName ?? 'missing'}) does not match expected ${options.expectedVersionName}.`)
      if (options.expectedVersionCode !== undefined && manifest.versionCode !== options.expectedVersionCode)
        errors.push(`AAB manifest android:versionCode (${manifest.versionCode ?? 'missing'}) does not match expected ${options.expectedVersionCode}.`)
    }
  }

  return {
    valid: errors.length === 0,
    aabPath,
    sha256,
    bytes,
    jarsignerVerified,
    signerFingerprints,
    manifest,
    errors,
    warnings,
  }
}

function validateReleaseNotes(notes?: Record<string, string>): PlayLocalizedText[] | undefined {
  if (!notes || Object.keys(notes).length === 0) return undefined

  const result: PlayLocalizedText[] = []

  for (const [rawLocale, rawText] of Object.entries(notes)) {
    const language = rawLocale.trim()
    if (!LOCALE_PATTERN.test(language)) {
      throw new GooglePlayError({
        code: 'invalid-input',
        severity: 'error',
        message: `Invalid Google Play release note locale: ${JSON.stringify(rawLocale)}.`,
        remediation: 'Use BCP-47 locale tags such as en-US or de-DE.',
      })
    }

    const text = String(rawText ?? '').trim()
    if (!text) continue

    if (text.length > PLAY_RELEASE_NOTES_MAX_CHARS) {
      throw new GooglePlayError({
        code: 'invalid-input',
        severity: 'error',
        message: `Google Play release notes for ${language} are ${text.length} characters (maximum ${PLAY_RELEASE_NOTES_MAX_CHARS}).`,
        remediation: `Shorten the ${language} release notes to ${PLAY_RELEASE_NOTES_MAX_CHARS} characters or fewer.`,
      })
    }

    result.push({ language, text })
  }

  return result.length ? result.sort((a, b) => a.language.localeCompare(b.language)) : undefined
}

function releaseMatches(existing: PlayTrackRelease | undefined, desired: PlayTrackRelease): boolean {
  if (!existing) return false
  if (existing.status !== desired.status) return false
  if ((existing.userFraction ?? null) !== (desired.userFraction ?? null)) return false
  if ((existing.name ?? '') !== (desired.name ?? '')) return false

  const existingCodes = [...(existing.versionCodes ?? [])].map(String).sort()
  const desiredCodes = [...(desired.versionCodes ?? [])].map(String).sort()
  if (existingCodes.length !== desiredCodes.length || existingCodes.some((c, i) => c !== desiredCodes[i]))
    return false

  const existingNotes = [...(existing.releaseNotes ?? [])].sort((a, b) => a.language.localeCompare(b.language))
  const desiredNotes = [...(desired.releaseNotes ?? [])].sort((a, b) => a.language.localeCompare(b.language))
  if (existingNotes.length !== desiredNotes.length) return false

  return existingNotes.every((n, i) => n.language === desiredNotes[i]!.language && n.text === desiredNotes[i]!.text)
}

function isRetryablePlayError(error: unknown): boolean {
  if (error instanceof GooglePlayError) {
    if (error.diagnostic.code === 'edit-expired') return true
    if (error.status !== undefined && (error.status === 429 || error.status >= 500)) return true
  }

  return false
}

/**
 * Execute an idempotent Google Play track edit:
 * opens an edit, inspects existing bundles and tracks, uploads the signed AAB
 * (skipping duplicate upload if the exact versionCode/SHA-256 is already present),
 * optionally uploads ProGuard/R8 mapping, updates the target track, validates the
 * edit, and commits (or deletes the uncommitted edit in plan/validateOnly/error).
 * Retries transient 5xx/429/edit-expired errors with a fresh edit cleanly.
 */
export async function syncGooglePlayTrackEdit(
  api: AndroidPlayApi,
  options: SyncGooglePlayTrackEditOptions,
): Promise<SyncGooglePlayTrackEditResult> {
  assertNotAborted(options.signal, 'Google Play track edit')
  const mode: AndroidDeliveryMode = options.mode ?? 'apply'
  const packageName = options.packageName?.trim()
  const track = options.track?.trim()
  const releaseStatus: PlayReleaseStatus = options.status ?? 'completed'
  const maxRetries = options.maxRetries ?? 1
  const retryDelayMs = options.retryDelayMs ?? 1_000
  const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
  const step = options.onStep ?? (() => {})

  if (mode !== 'plan' && mode !== 'apply')
    throw new GooglePlayError({ code: 'invalid-input', severity: 'error', message: `Invalid mode: ${String(options.mode)}.`, remediation: 'Use "plan" or "apply".' })
  if (!packageName || !PACKAGE_NAME_PATTERN.test(packageName))
    throw new GooglePlayError({ code: 'invalid-input', severity: 'error', message: `Invalid packageName: ${JSON.stringify(options.packageName)}.`, remediation: 'Use a valid reverse-DNS Android package name.' })
  if (!track || !TRACK_PATTERN.test(track))
    throw new GooglePlayError({ code: 'invalid-input', severity: 'error', message: `Invalid Google Play track: ${JSON.stringify(options.track)}.`, remediation: 'Use internal, alpha, beta, production, or a valid custom track name.' })
  if (!Number.isSafeInteger(options.versionCode) || options.versionCode <= 0 || options.versionCode > ANDROID_MAX_VERSION_CODE)
    throw new GooglePlayError({ code: 'invalid-input', severity: 'error', message: `Invalid versionCode: ${String(options.versionCode)}.`, remediation: `Use an integer between 1 and ${ANDROID_MAX_VERSION_CODE}.` })
  if (!VALID_RELEASE_STATUSES.has(releaseStatus))
    throw new GooglePlayError({ code: 'invalid-input', severity: 'error', message: `Invalid release status: ${String(options.status)}.`, remediation: 'Use completed, draft, halted, or inProgress.' })

  if (releaseStatus === 'inProgress') {
    if (options.userFraction === undefined || !Number.isFinite(options.userFraction) || options.userFraction <= 0 || options.userFraction >= 1) {
      throw new GooglePlayError({
        code: 'invalid-input',
        severity: 'error',
        message: `Staged rollout (status "inProgress") requires userFraction strictly between 0 and 1, got ${String(options.userFraction)}.`,
        remediation: 'Pass --rollout between 0.01 and 0.99 (e.g. 0.1 for 10%).',
      })
    }
  }
  else if (options.userFraction !== undefined) {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: `userFraction is only valid when release status is "inProgress" (got status "${releaseStatus}").`,
      remediation: 'Omit userFraction or set status to "inProgress".',
    })
  }

  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0)
    throw new GooglePlayError({ code: 'invalid-input', severity: 'error', message: 'maxRetries must be a non-negative integer.', remediation: 'Set maxRetries >= 0.' })

  const releaseNotes = validateReleaseNotes(options.releaseNotes)
  const desiredRelease: PlayTrackRelease = {
    versionCodes: [String(options.versionCode)],
    status: releaseStatus,
    ...(options.releaseName?.trim() ? { name: options.releaseName.trim() } : options.versionName?.trim() ? { name: `${options.versionName.trim()} (${options.versionCode})` } : {}),
    ...(options.userFraction !== undefined ? { userFraction: options.userFraction } : {}),
    ...(releaseNotes ? { releaseNotes } : {}),
  }

  let attempts = 0
  const warnings: string[] = []

  for (;;) {
    attempts += 1
    assertNotAborted(options.signal, 'Google Play track edit')

    let editId: string | null = null
    let committed = false
    let validated = false
    let uploadAction: PlayUploadAction = 'skipped'
    let uploadedBundle: PlayBundle | null = null
    let mappingUploaded = false
    let trackAction: PlayTrackAction = 'skipped'
    let currentTrackVersionCodes: number[] = []
    let nextSuggestedVersionCode = options.versionCode + 1

    try {
      const edit = await api.createEdit(packageName, options.signal)
      editId = edit.id
      step(`Opened Google Play edit ${editId} for ${packageName}`)

      const [bundles, tracks] = await Promise.all([
        api.listBundles(packageName, editId, options.signal),
        api.listTracks(packageName, editId, options.signal),
      ])

      nextSuggestedVersionCode = nextAndroidVersionCode({
        storeBundles: bundles,
        storeTracks: tracks,
        localVersionCode: options.versionCode,
      })

      const currentTrack = tracks.find(t => t.track === track)
      currentTrackVersionCodes = (currentTrack?.releases ?? [])
        .flatMap(r => (r.versionCodes ?? []).map(Number))
        .filter(n => Number.isSafeInteger(n))

      const existingBundle = bundles.find(b => b.versionCode === options.versionCode) ?? null
      const expectedSha = options.aabSha256?.toLowerCase() ?? (options.aabPath && existsSync(options.aabPath) ? sha256File(options.aabPath).sha256.toLowerCase() : null)

      if (existingBundle) {
        if (expectedSha && existingBundle.sha256 && existingBundle.sha256.toLowerCase() !== expectedSha) {
          throw new GooglePlayError({
            code: 'version-code-conflict',
            severity: 'error',
            message: `Google Play already has versionCode ${options.versionCode} with SHA-256 ${existingBundle.sha256}, which differs from local AAB SHA-256 ${expectedSha}.`,
            remediation: `Bump android.versionCode to ${nextSuggestedVersionCode} and rebuild before uploading a different binary.`,
          })
        }

        uploadedBundle = existingBundle
        uploadAction = 'reused-existing-bundle'
        step(`Reusing existing Google Play bundle versionCode ${options.versionCode}; skipping duplicate upload`)
      }
      else if (mode === 'plan') {
        uploadAction = options.aabPath ? 'planned' : 'skipped'
      }
      else if (options.aabPath) {
        assertNotAborted(options.signal, 'Google Play AAB upload')
        step(`Uploading signed AAB (${options.aabPath}) to edit ${editId}`)
        const bytes = new Uint8Array(readFileSync(options.aabPath))
        const uploaded = await api.uploadBundle(packageName, editId, bytes, options.signal)
        if (uploaded.versionCode !== options.versionCode) {
          throw new GooglePlayError({
            code: 'validation-failed',
            severity: 'error',
            message: `Uploaded AAB reported versionCode ${uploaded.versionCode}, expected ${options.versionCode}.`,
            remediation: 'Verify the built AAB manifest versionCode matches the release tag.',
          })
        }

        uploadedBundle = uploaded
        uploadAction = 'uploaded'

        if (options.mappingPath && existsSync(options.mappingPath)) {
          assertNotAborted(options.signal, 'Google Play deobfuscation upload')
          const mappingBytes = new Uint8Array(readFileSync(options.mappingPath))
          await api.uploadDeobfuscationFile(packageName, editId, uploaded.versionCode, mappingBytes, options.deobfuscationType ?? 'proguard', options.signal)
          mappingUploaded = true
        }
      }

      // Reconcile track release
      const matchingExisting = (currentTrack?.releases ?? []).find(r =>
        (r.versionCodes ?? []).map(String).includes(String(options.versionCode)),
      )
      const alreadyIdentical = releaseMatches(matchingExisting, desiredRelease)

      if (alreadyIdentical) {
        trackAction = 'unchanged'
      }
      else if (mode === 'plan') {
        trackAction = 'would-update'
      }
      else {
        assertNotAborted(options.signal, 'Google Play track update')
        // Preserve any unrelated active completed release only when staging a draft/inProgress rollout;
        // otherwise place the desired release on the track cleanly.
        const nextReleases: PlayTrackRelease[] = [desiredRelease]
        await api.updateTrack(packageName, editId, track, nextReleases, options.signal)
        trackAction = 'updated'
      }

      if (mode === 'apply') {
        assertNotAborted(options.signal, 'Google Play edit validation')
        await api.validateEdit(packageName, editId, options.signal)
        validated = true

        if (!options.validateOnly) {
          assertNotAborted(options.signal, 'Google Play edit commit')
          await api.commitEdit(packageName, editId, {
            changesNotSentForReview: options.changesNotSentForReview,
            signal: options.signal,
          })
          committed = true
        }
      }

      return {
        mode,
        editId,
        attempts,
        uploadAction,
        uploadedBundle,
        mappingUploaded,
        track,
        releaseStatus,
        trackAction,
        validated,
        committed,
        changesNotSentForReview: options.changesNotSentForReview === true,
        currentTrackVersionCodes,
        nextSuggestedVersionCode,
        bootstrapDiagnostics: [],
        errors: [],
        warnings,
      }
    }
    catch (error) {
      if (isAbortError(error)) {
        throw error
      }

      if (attempts <= maxRetries && isRetryablePlayError(error)) {
        warnings.push(`Attempt ${attempts} failed with retryable Google Play error (${error instanceof Error ? error.message : String(error)}); retrying with a fresh edit.`)
        await sleep(retryDelayMs)
        continue
      }

      throw error
    }
    finally {
      // Always clean up uncommitted edits so no dangling edit sessions are leaked.
      if (editId && !committed) {
        try {
          await api.deleteEdit(packageName, editId)
        }
        catch {
          // Best-effort cleanup; never mask the original error.
        }
      }
    }
  }
}

/**
 * Compute deterministic SHA-256 digest of an Android delivery receipt.
 */
export function computeAndroidDeliveryReceiptHash(receipt: Omit<AndroidPlayDeliveryReceipt, 'receiptSha256'> & { receiptSha256?: string }): string {
  const { receiptSha256: _ignored, ...body } = receipt
  return createHash('sha256').update(canonicalJson(body)).digest('hex')
}

function finalizeReceipt(body: Omit<AndroidPlayDeliveryReceipt, 'receiptSha256'>): AndroidPlayDeliveryReceipt {
  return {
    ...body,
    receiptSha256: computeAndroidDeliveryReceiptHash(body),
  }
}

/**
 * Verify schema version and SHA-256 integrity of an Android delivery receipt.
 */
export function verifyAndroidDeliveryReceipt(receipt: unknown): receipt is AndroidPlayDeliveryReceipt {
  if (!receipt || typeof receipt !== 'object') return false

  const candidate = receipt as Partial<AndroidPlayDeliveryReceipt>
  if (candidate.schemaVersion !== '1.0.0') return false
  if (typeof candidate.receiptSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(candidate.receiptSha256)) return false
  if (!candidate.source || !candidate.app || !candidate.upload) return false

  return computeAndroidDeliveryReceiptHash(candidate as AndroidPlayDeliveryReceipt) === candidate.receiptSha256
}

/**
 * Atomically persist an Android delivery receipt to disk (0o600 temp file + rename).
 */
export function writeAndroidDeliveryReceipt(filePath: string, receipt: AndroidPlayDeliveryReceipt): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const temporary = `${filePath}.${randomUUID()}.tmp`

  try {
    writeFileSync(temporary, `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    renameSync(temporary, filePath)
  }
  catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

/**
 * Read and verify a previously persisted Android delivery receipt from disk.
 */
export function readAndroidDeliveryReceipt(filePath: string): { receipt: AndroidPlayDeliveryReceipt | null, valid: boolean, error?: string } {
  if (!existsSync(filePath))
    return { receipt: null, valid: false }

  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!verifyAndroidDeliveryReceipt(parsed))
      return { receipt: null, valid: false, error: `Android delivery receipt at ${filePath} failed schema or SHA-256 integrity verification.` }

    return { receipt: parsed, valid: true }
  }
  catch (error) {
    return {
      receipt: null,
      valid: false,
      error: `Could not parse Android delivery receipt at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/**
 * Reusable end-to-end Android & Google Play delivery orchestrator.
 *
 * Binds source, packages, test gates, signed AAB verification, R8 mapping hash,
 * Google Play track edit execution/validation/retry, and bootstrap diagnostics
 * into an atomically persisted SHA-256-verified delivery receipt.
 */
export async function deliverAndroidGooglePlayRelease(options: DeliverAndroidGooglePlayOptions): Promise<AndroidPlayDeliveryReceipt> {
  const mode: AndroidDeliveryMode = options.mode ?? 'apply'
  const track = options.track?.trim() || 'internal'
  const releaseStatus: PlayReleaseStatus = options.releaseStatus ?? 'completed'
  const now = options.now ?? Date.now
  const step = options.onStep ?? (() => {})
  const errors: string[] = []
  const warnings: string[] = []
  const bootstrapDiagnostics: GooglePlayDiagnostic[] = []

  const packageName = options.packageName?.trim()
  const versionName = options.versionName?.trim()
  if (mode !== 'plan' && mode !== 'apply')
    throw new GooglePlayError({ code: 'invalid-input', severity: 'error', message: `Invalid mode: ${String(options.mode)}.`, remediation: 'Use "plan" or "apply".' })
  if (!packageName || !PACKAGE_NAME_PATTERN.test(packageName))
    throw new GooglePlayError({ code: 'invalid-input', severity: 'error', message: `Invalid packageName: ${JSON.stringify(options.packageName)}.`, remediation: 'Use a valid reverse-DNS Android package name.' })
  if (!versionName)
    throw new GooglePlayError({ code: 'invalid-input', severity: 'error', message: 'versionName must be non-empty.', remediation: 'Pass a semantic version name such as 1.2.0.' })
  if (!Number.isSafeInteger(options.versionCode) || options.versionCode <= 0 || options.versionCode > ANDROID_MAX_VERSION_CODE)
    throw new GooglePlayError({ code: 'invalid-input', severity: 'error', message: `Invalid versionCode: ${String(options.versionCode)}.`, remediation: `Use an integer between 1 and ${ANDROID_MAX_VERSION_CODE}.` })
  if (!options.source?.tag?.trim())
    throw new GooglePlayError({ code: 'invalid-input', severity: 'error', message: 'source.tag is required to bind an Android delivery receipt.', remediation: 'Pass the release git tag.' })

  let aabValidation: AndroidAabValidationResult | null = null
  const mappingPath = options.mappingPath && existsSync(options.mappingPath) ? options.mappingPath : null
  const mappingSha256 = mappingPath ? sha256File(mappingPath).sha256 : null
  let uploadStatus: PlayUploadAction = 'skipped'
  let aabSha256: string | null = null
  let aabBytes: number | null = null
  let uploadedVersionCode: number | null = null
  let attemptCount = 0
  let uploadError: string | undefined
  let trackEdit: AndroidPlayDeliveryReceipt['trackEdit'] = null

  const persist = (status: AndroidDeliveryReceiptStatus): AndroidPlayDeliveryReceipt => {
    const receipt = finalizeReceipt({
      schemaVersion: '1.0.0',
      generatedAt: new Date(now()).toISOString(),
      mode,
      status,
      source: { ...options.source },
      packages: [...(options.packages ?? [])],
      tests: options.tests ? { ...options.tests } : null,
      app: {
        packageName,
        versionName,
        versionCode: options.versionCode,
        track,
        releaseStatus,
      },
      signing: {
        aabValidation,
        mappingPath,
        mappingSha256,
      },
      upload: {
        status: uploadStatus,
        aabSha256,
        aabBytes,
        uploadedVersionCode,
        attemptCount,
        ...(uploadError ? { error: uploadError } : {}),
      },
      trackEdit,
      bootstrapDiagnostics: [...bootstrapDiagnostics],
      errors: [...errors],
      warnings: [...warnings],
    })
    if (options.receiptPath)
      writeAndroidDeliveryReceipt(options.receiptPath, receipt)
    return receipt
  }

  try {
    assertNotAborted(options.signal)

    // 1. Refuse delivery if test gate failed
    if (options.tests && !options.tests.passed) {
      errors.push(`Release test gate failed${options.tests.summary ? `: ${options.tests.summary}` : '.'}`)
      return persist('failed')
    }

    // 2. Inspect prior receipt for integrity warnings / context
    if (options.receiptPath && existsSync(options.receiptPath)) {
      const prior = readAndroidDeliveryReceipt(options.receiptPath)
      if (!prior.valid && prior.error)
        warnings.push(prior.error)
    }

    // 3. Validate signed AAB before touching Google Play
    if (options.aabPath) {
      step(`Validating signed AAB ${options.aabPath}`)
      aabValidation = await validateSignedAndroidAab({
        aab: options.aabPath,
        expectedPackageName: packageName,
        expectedVersionName: versionName,
        expectedVersionCode: options.versionCode,
        expectedSignerSha256: options.expectedSignerSha256,
        verifyManifest: options.verifyManifest,
        run: options.run,
        signal: options.signal,
      })
      aabSha256 = aabValidation.sha256
      aabBytes = aabValidation.bytes
      warnings.push(...aabValidation.warnings)

      if (!aabValidation.valid) {
        uploadStatus = 'failed'
        errors.push(...aabValidation.errors)
        return persist('failed')
      }
    }

    // 4. Execute Google Play track edit (plan / validateOnly / apply with retry)
    assertNotAborted(options.signal)
    const editResult = await syncGooglePlayTrackEdit(options.api, {
      packageName,
      versionCode: options.versionCode,
      versionName,
      track,
      status: releaseStatus,
      userFraction: options.userFraction,
      releaseName: options.releaseName,
      releaseNotes: options.releaseNotes,
      mode,
      validateOnly: options.validateOnly,
      changesNotSentForReview: options.changesNotSentForReview,
      aabPath: options.aabPath,
      aabSha256,
      mappingPath: mappingPath ?? undefined,
      maxRetries: options.maxRetries,
      retryDelayMs: options.retryDelayMs,
      sleep: options.sleep,
      signal: options.signal,
      onStep: step,
    })

    attemptCount = editResult.attempts
    uploadStatus = editResult.uploadAction
    uploadedVersionCode = editResult.uploadedBundle?.versionCode ?? null
    warnings.push(...editResult.warnings)
    bootstrapDiagnostics.push(...editResult.bootstrapDiagnostics)
    trackEdit = {
      editId: editResult.editId,
      validated: editResult.validated,
      committed: editResult.committed,
      trackAction: editResult.trackAction,
      currentTrackVersionCodes: editResult.currentTrackVersionCodes,
      nextSuggestedVersionCode: editResult.nextSuggestedVersionCode,
      changesNotSentForReview: editResult.changesNotSentForReview,
    }

    if (mode === 'plan')
      return persist('planned')
    if (options.validateOnly)
      return persist(editResult.validated ? 'validated' : 'failed')

    return persist(editResult.committed ? 'committed' : 'blocked')
  }
  catch (error) {
    if (error instanceof GooglePlayError && error.diagnostic.code === 'invalid-input')
      throw error

    const diagnostic = diagnoseGooglePlayError(error, packageName)
    bootstrapDiagnostics.push(diagnostic)

    if (isAbortError(error) || diagnostic.code === 'cancelled') {
      errors.push(diagnostic.message)
      return persist('cancelled')
    }

    uploadStatus = uploadStatus === 'skipped' ? 'failed' : uploadStatus
    uploadError = diagnostic.message
    errors.push(`${diagnostic.message} ${diagnostic.remediation}`.trim())

    const isBootstrapBlocked = [
      'app-not-bootstrapped',
      'draft-app-requires-draft-status',
      'insufficient-permissions',
      'authentication-failed',
    ].includes(diagnostic.code)
    return persist(isBootstrapBlocked ? 'blocked' : 'failed')
  }
}

/**
 * Format a concise human-readable summary of an Android Google Play delivery receipt.
 */
export function formatAndroidDeliverySummary(receipt: AndroidPlayDeliveryReceipt): string {
  const lines: string[] = [
    `Android Google Play Delivery (${receipt.mode}): ${receipt.status}`,
    `  App: ${receipt.app.packageName} ${receipt.app.versionName} (versionCode ${receipt.app.versionCode}, track=${receipt.app.track}, status=${receipt.app.releaseStatus})`,
    `  Source: tag=${receipt.source.tag}${receipt.source.commitSha ? ` sha=${receipt.source.commitSha.slice(0, 12)}` : ''}${receipt.source.branch ? ` branch=${receipt.source.branch}` : ''}`,
    `  Upload: ${receipt.upload.status}${receipt.upload.aabSha256 ? ` (sha256=${receipt.upload.aabSha256.slice(0, 16)}...)` : ''}`,
  ]

  if (receipt.signing.aabValidation) {
    const a = receipt.signing.aabValidation
    lines.push(`  AAB signing: ${a.valid ? 'valid' : 'invalid'} (jarsigner=${a.jarsignerVerified ? 'ok' : 'failed'})`)
  }

  if (receipt.trackEdit) {
    const t = receipt.trackEdit
    lines.push(`  Track edit: ${t.trackAction} (validated=${t.validated}, committed=${t.committed}${t.nextSuggestedVersionCode ? `, nextVersionCode=${t.nextSuggestedVersionCode}` : ''})`)
  }

  if (receipt.bootstrapDiagnostics.length) {
    lines.push('  Bootstrap / Play Diagnostics:')
    for (const d of receipt.bootstrapDiagnostics)
      lines.push(`    - [${d.code}] ${d.message} ${d.remediation}`)
  }

  if (receipt.warnings.length) {
    lines.push('  Warnings:')
    for (const warning of receipt.warnings)
      lines.push(`    - ${warning}`)
  }

  if (receipt.errors.length) {
    lines.push('  Errors:')
    for (const error of receipt.errors)
      lines.push(`    - ${error}`)
  }

  lines.push(`  Receipt SHA-256: ${receipt.receiptSha256}`)
  return lines.join('\n')
}

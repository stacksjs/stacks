/**
 * Google Play Android Publisher v3 client for reusable Android delivery.
 *
 * Authenticates with a Google Cloud service account JSON key using WebCrypto
 * RS256 JWT assertion exchanged for a short-lived OAuth2 bearer token
 * (`https://www.googleapis.com/auth/androidpublisher`), with automatic renewal
 * and AbortSignal cancellation support.
 */
import { existsSync, readFileSync } from 'node:fs'
import process from 'node:process'
import { assertNoUndecryptedEnvValues } from '@stacksjs/env'

const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token'
const ANDROID_PUBLISHER_SCOPE = 'https://www.googleapis.com/auth/androidpublisher'
const API_BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications'
const UPLOAD_BASE = 'https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications'

export const ANDROID_MAX_VERSION_CODE = 2_100_000_000

export interface GooglePlayServiceAccountCredentials {
  clientEmail: string
  privateKey: string
  tokenUri: string
  projectId?: string
}

export type GooglePlayDiagnosticCode
  = | 'invalid-input'
    | 'cancelled'
    | 'authentication-failed'
    | 'insufficient-permissions'
    | 'app-not-bootstrapped'
    | 'draft-app-requires-draft-status'
    | 'version-code-conflict'
    | 'signing-key-mismatch'
    | 'edit-expired'
    | 'validation-failed'
    | 'api-error'

export interface GooglePlayDiagnostic {
  code: GooglePlayDiagnosticCode
  severity: 'error' | 'warning'
  message: string
  remediation: string
}

export class GooglePlayError extends Error {
  readonly diagnostic: GooglePlayDiagnostic
  readonly status?: number

  constructor(diagnostic: GooglePlayDiagnostic, options?: { status?: number, cause?: unknown }) {
    super(`${diagnostic.message} ${diagnostic.remediation}`.trim(), options)
    this.name = 'GooglePlayError'
    this.diagnostic = diagnostic
    this.status = options?.status
  }
}

export interface PlayEdit {
  id: string
  expiryTimeSeconds: string
}

export interface PlayBundle {
  versionCode: number
  sha1?: string
  sha256?: string
}

export type PlayReleaseStatus = 'completed' | 'draft' | 'halted' | 'inProgress'

export interface PlayLocalizedText {
  language: string
  text: string
}

export interface PlayTrackRelease {
  name?: string
  versionCodes?: string[]
  status: PlayReleaseStatus
  userFraction?: number
  releaseNotes?: PlayLocalizedText[]
}

export interface PlayTrack {
  track: string
  releases: PlayTrackRelease[]
}

const b64url = (value: string | ArrayBuffer | Uint8Array): string =>
  Buffer.from(typeof value === 'string' ? value : new Uint8Array(value)).toString('base64url')

function normalizePem(raw: string): string {
  return raw.replace(/\\n/g, '\n').trim()
}

function parseServiceAccountJson(raw: string, source: string): GooglePlayServiceAccountCredentials {
  let text = raw.trim()

  if (!text.startsWith('{')) {
    try {
      const decoded = Buffer.from(text, 'base64').toString('utf8').trim()
      if (decoded.startsWith('{')) text = decoded
    }
    catch {
      // Fall through to JSON.parse error below.
    }
  }

  let parsed: Record<string, unknown>

  try {
    parsed = JSON.parse(text) as Record<string, unknown>
  }
  catch (error) {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: `Google Play service account credentials from ${source} are not valid JSON.`,
      remediation: 'Provide the service account JSON downloaded from Google Cloud IAM -> Service Accounts -> Keys.',
    }, { cause: error })
  }

  if (parsed.type !== undefined && parsed.type !== 'service_account') {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: `Google Play credentials from ${source} have type ${JSON.stringify(parsed.type)}, expected "service_account".`,
      remediation: 'Create a Google Cloud Service Account JSON key linked to your Play Console account.',
    })
  }

  const clientEmail = typeof parsed.client_email === 'string' ? parsed.client_email.trim() : ''
  const privateKey = typeof parsed.private_key === 'string' ? normalizePem(parsed.private_key) : ''
  const tokenUri = typeof parsed.token_uri === 'string' && parsed.token_uri.trim() ? parsed.token_uri.trim() : DEFAULT_TOKEN_URI
  const projectId = typeof parsed.project_id === 'string' && parsed.project_id.trim() ? parsed.project_id.trim() : undefined

  if (!clientEmail || !clientEmail.includes('@')) {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: `Google Play service account credentials from ${source} are missing a valid client_email.`,
      remediation: 'Download a fresh service account JSON key from Google Cloud IAM.',
    })
  }

  if (!privateKey.includes('-----BEGIN') || !privateKey.includes('PRIVATE KEY-----')) {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: `Google Play service account credentials from ${source} are missing a PEM private_key.`,
      remediation: 'Ensure the full PKCS#8 RSA private_key is preserved without truncation.',
    })
  }

  let parsedTokenUrl: URL

  try {
    parsedTokenUrl = new URL(tokenUri)
  }
  catch {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: `Google Play service account token_uri is not a valid URL: ${JSON.stringify(tokenUri)}.`,
      remediation: `Use ${DEFAULT_TOKEN_URI} or a valid HTTPS OAuth2 token endpoint.`,
    })
  }

  if (parsedTokenUrl.protocol !== 'https:' && parsedTokenUrl.hostname !== '127.0.0.1' && parsedTokenUrl.hostname !== 'localhost') {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: `Google Play service account token_uri must use HTTPS: ${tokenUri}.`,
      remediation: `Use ${DEFAULT_TOKEN_URI}.`,
    })
  }

  return { clientEmail, privateKey, tokenUri, ...(projectId ? { projectId } : {}) }
}

/**
 * Load Google Play service account credentials from the environment:
 * `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` (inline JSON or base64 JSON),
 * `GOOGLE_PLAY_SERVICE_ACCOUNT_PATH`, or `GOOGLE_APPLICATION_CREDENTIALS`.
 * Returns `null` when none are configured.
 */
export function googlePlayCredentials(env: Record<string, string | undefined> = process.env): GooglePlayServiceAccountCredentials | null {
  assertNoUndecryptedEnvValues(env, [
    'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON',
    'GOOGLE_PLAY_SERVICE_ACCOUNT_PATH',
    'GOOGLE_APPLICATION_CREDENTIALS',
  ])

  const inline = env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON?.trim()
  if (inline)
    return parseServiceAccountJson(inline, 'GOOGLE_PLAY_SERVICE_ACCOUNT_JSON')

  const filePath = env.GOOGLE_PLAY_SERVICE_ACCOUNT_PATH?.trim() || env.GOOGLE_APPLICATION_CREDENTIALS?.trim()
  if (!filePath) return null

  if (!existsSync(filePath)) {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: `Google Play service account key file does not exist: ${filePath}.`,
      remediation: 'Point GOOGLE_PLAY_SERVICE_ACCOUNT_PATH (or GOOGLE_APPLICATION_CREDENTIALS) to an existing service account JSON key.',
    })
  }

  return parseServiceAccountJson(readFileSync(filePath, 'utf8'), filePath)
}

/**
 * Sign a short-lived RS256 JWT assertion for Google OAuth2 service account exchange.
 */
export async function googlePlayServiceAccountJwt(
  credentials: GooglePlayServiceAccountCredentials,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  const der = Buffer.from(
    credentials.privateKey.replace(/-----BEGIN [^-]+-----|-----END [^-]+-----|\s+/g, ''),
    'base64',
  )
  const key = await crypto.subtle.importKey(
    'pkcs8',
    der,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = b64url(JSON.stringify({
    iss: credentials.clientEmail,
    scope: ANDROID_PUBLISHER_SCOPE,
    aud: credentials.tokenUri,
    iat: nowSeconds,
    exp: nowSeconds + 3600,
  }))
  const body = `${header}.${claims}`
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(body))
  return `${body}.${b64url(signature)}`
}

/**
 * Exchange a signed service account JWT for a Google OAuth2 bearer token.
 */
export async function googlePlayAccessToken(
  credentials: GooglePlayServiceAccountCredentials,
  options: { fetchImpl?: typeof fetch, now?: () => number, signal?: AbortSignal } = {},
): Promise<{ token: string, renewAt: number }> {
  const fetchImpl = options.fetchImpl ?? fetch
  const now = options.now ?? Date.now
  const nowSeconds = Math.floor(now() / 1000)
  const assertion = await googlePlayServiceAccountJwt(credentials, nowSeconds)
  const form = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  })
  const response = await fetchImpl(credentials.tokenUri, {
    method: 'POST',
    signal: options.signal ?? AbortSignal.timeout(30_000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  })
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new GooglePlayError({
      code: 'authentication-failed',
      severity: 'error',
      message: `Google OAuth2 token exchange failed with HTTP ${response.status}${body ? `: ${body.slice(0, 300)}` : ''}.`,
      remediation: 'Verify the Google Play service account key has not been revoked and the system clock is accurate.',
    }, { status: response.status })
  }
  const payload = await response.json() as { access_token?: string, expires_in?: number }
  if (!payload.access_token) {
    throw new GooglePlayError({
      code: 'authentication-failed',
      severity: 'error',
      message: 'Google OAuth2 token exchange returned no access_token.',
      remediation: 'Check the service account JSON token_uri and Google Cloud IAM key status.',
    })
  }
  const expiresIn = typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in) ? payload.expires_in : 3600
  return {
    token: payload.access_token,
    renewAt: now() + Math.max(60, expiresIn - 120) * 1000,
  }
}

/**
 * Translate a Google Play API HTTP failure or exception into an actionable
 * bootstrap/permission/signing diagnostic.
 */
export function diagnoseGooglePlayError(error: unknown, packageName?: string): GooglePlayDiagnostic {
  if (error instanceof GooglePlayError)
    return error.diagnostic

  const message = error instanceof Error ? error.message : String(error)
  const name = error instanceof Error ? error.name : ''
  const appLabel = packageName ? ` for ${packageName}` : ''

  if (name === 'AbortError' || /\b(?:aborted|cancelled|canceled)\b/i.test(message)) {
    return {
      code: 'cancelled',
      severity: 'error',
      message: `Google Play delivery${appLabel} was cancelled before completion.`,
      remediation: 'Re-run delivery to resume idempotently without duplicating version codes.',
    }
  }

  if (/answered 401\b|\bUNAUTHENTICATED\b|\binvalid_grant\b/i.test(message)) {
    return {
      code: 'authentication-failed',
      severity: 'error',
      message: `Google Play rejected the service account credentials (HTTP 401)${appLabel}.`,
      remediation: 'Verify GOOGLE_PLAY_SERVICE_ACCOUNT_JSON / GOOGLE_PLAY_SERVICE_ACCOUNT_PATH points to an active service account key.',
    }
  }

  if (/answered 404\b|\bPACKAGE_NOT_FOUND\b|Application not found/i.test(message)) {
    return {
      code: 'app-not-bootstrapped',
      severity: 'error',
      message: `Google Play does not recognize package${appLabel || ''} (HTTP 404).`,
      remediation: 'Create the app in Google Play Console and upload the initial signed AAB manually once before using the Android Publisher API.',
    }
  }

  if (/Only releases with status draft may be created on draft app/i.test(message)) {
    return {
      code: 'draft-app-requires-draft-status',
      severity: 'error',
      message: `The Play Console app${appLabel} is still in Draft state and only accepts releases with status "draft".`,
      remediation: 'Pass --status draft (or complete the initial Play Console store listing and first release setup).',
    }
  }

  if (/version code \d+ has already been used|APK_VERSION_CODE_ALREADY_USED|already been used/i.test(message)) {
    return {
      code: 'version-code-conflict',
      severity: 'error',
      message: `Google Play rejected the AAB because its versionCode has already been used${appLabel}.`,
      remediation: 'Increment android.versionCode (or pass --version-code with the next unused integer) and rebuild the signed AAB.',
    }
  }

  if (/wrong signature|not signed with|upload certificate|JAR_SIGNATURE|APK_HAS_WRONG_SIGNATURE/i.test(message)) {
    return {
      code: 'signing-key-mismatch',
      severity: 'error',
      message: `Google Play rejected the AAB signing certificate${appLabel}.`,
      remediation: 'Sign the AAB with the registered Play App Signing upload keystore (CRAFT_ANDROID_KEYSTORE / CRAFT_ANDROID_KEY_ALIAS).',
    }
  }

  if (/edit has expired|edit was already committed|EDIT_EXPIRED/i.test(message)) {
    return {
      code: 'edit-expired',
      severity: 'error',
      message: `The Google Play edit session expired or was invalidated before commit${appLabel}.`,
      remediation: 'Retry the delivery so a fresh edit session is opened and committed.',
    }
  }

  if (/answered 403\b|\bPERMISSION_DENIED\b|\bprojectNotLinked\b|insufficient permissions/i.test(message)) {
    return {
      code: 'insufficient-permissions',
      severity: 'error',
      message: `The service account lacks Google Play Console permission${appLabel} (HTTP 403).`,
      remediation: 'Enable Google Play Android Developer API in Google Cloud and grant the service account Release Manager / Manage production & testing tracks in Play Console -> Users and permissions.',
    }
  }

  return {
    code: 'api-error',
    severity: 'error',
    message,
    remediation: 'Inspect the Google Play API error detail and retry once resolved.',
  }
}

/**
 * Compute the strictly next unused Android versionCode from existing store
 * bundles, track releases, and optional local baseline.
 */
export function nextAndroidVersionCode(input: {
  storeBundles?: readonly Pick<PlayBundle, 'versionCode'>[]
  storeTracks?: readonly PlayTrack[]
  localVersionCode?: number
}): number {

  let maxCode = 0

  for (const bundle of input.storeBundles ?? []) {
    if (Number.isSafeInteger(bundle.versionCode) && bundle.versionCode > maxCode)
      maxCode = bundle.versionCode
  }

  for (const track of input.storeTracks ?? []) {
    for (const release of track.releases ?? []) {
      for (const raw of release.versionCodes ?? []) {
        const code = Number(raw)
        if (Number.isSafeInteger(code) && code > maxCode)
          maxCode = code
      }
    }
  }

  if (input.localVersionCode !== undefined && Number.isSafeInteger(input.localVersionCode) && input.localVersionCode > maxCode)
    maxCode = input.localVersionCode

  const next = maxCode + 1
  if (next > ANDROID_MAX_VERSION_CODE) {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: `Computed next Android versionCode (${next}) exceeds Google Play maximum (${ANDROID_MAX_VERSION_CODE}).`,
      remediation: 'Inspect existing version codes and ensure versionCode stays below 2,100,000,000.',
    })
  }

  return next
}

function validatePackageName(packageName: string): string {
  const trimmed = packageName?.trim()
  if (!trimmed || !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/.test(trimmed)) {
    throw new GooglePlayError({
      code: 'invalid-input',
      severity: 'error',
      message: `Invalid Android package name: ${JSON.stringify(packageName)}.`,
      remediation: 'Use a valid reverse-DNS Android applicationId (e.g. com.example.app).',
    })
  }

  return trimmed
}

export class GooglePlayPublisher {
  private token: string
  private renewAt: number
  private renewing?: Promise<void>

  constructor(
    token: string,
    private fetchImpl: typeof fetch = fetch,
    private tokenProvider?: () => Promise<{ token: string, renewAt: number }>,
    renewAt: number = Number.POSITIVE_INFINITY,
    private now: () => number = Date.now,
  ) {
    this.token = token
    this.renewAt = renewAt
  }

  static async connect(
    credentials: GooglePlayServiceAccountCredentials,
    options: { fetchImpl?: typeof fetch, now?: () => number, signal?: AbortSignal } = {},
  ): Promise<GooglePlayPublisher> {
    const fetchImpl = options.fetchImpl ?? fetch
    const now = options.now ?? Date.now
    const provider = () => googlePlayAccessToken(credentials, { fetchImpl, now })
    const initial = await googlePlayAccessToken(credentials, { fetchImpl, now, signal: options.signal })
    return new GooglePlayPublisher(initial.token, fetchImpl, provider, initial.renewAt, now)
  }

  private async authorization(): Promise<string> {
    if (this.tokenProvider && this.now() >= this.renewAt) {
      if (!this.renewing) {
        this.renewing = this.tokenProvider().then((issued) => {
          this.token = issued.token
          this.renewAt = issued.renewAt
        }).finally(() => { this.renewing = undefined })
      }

      await this.renewing
    }

    return `Bearer ${this.token}`
  }

  private async request<T = unknown>(url: string, init: RequestInit = {}, packageName?: string): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: await this.authorization(),
      ...(init.headers as Record<string, string> | undefined),
    }
    if (init.body !== undefined && !headers['Content-Type'])
      headers['Content-Type'] = 'application/json'

    const response = await this.fetchImpl(url, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(60_000),
      headers,
    })

    if (!response.ok) {
      const body = await response.text().catch(() => '')
      const rawMessage = `Google Play ${init.method ?? 'GET'} ${new URL(url).pathname} answered ${response.status}${body ? `: ${body.slice(0, 400)}` : ''}`
      const diagnostic = diagnoseGooglePlayError(new Error(rawMessage), packageName)
      throw new GooglePlayError(diagnostic, { status: response.status })
    }

    if (response.status === 204) return null as T

    const text = await response.text()
    return (text ? JSON.parse(text) : null) as T
  }

  async createEdit(packageName: string, signal?: AbortSignal): Promise<PlayEdit> {
    const pkg = validatePackageName(packageName)
    const data = await this.request<{ id?: string, expiryTimeSeconds?: string }>(
      `${API_BASE}/${encodeURIComponent(pkg)}/edits`,
      { method: 'POST', body: JSON.stringify({}), signal },
      pkg,
    )

    if (!data?.id) {
      throw new GooglePlayError({
        code: 'api-error',
        severity: 'error',
        message: `Google Play did not return an edit ID for ${pkg}.`,
        remediation: 'Retry the edit creation or verify Play Console API availability.',
      })
    }

    return { id: String(data.id), expiryTimeSeconds: String(data.expiryTimeSeconds ?? '') }
  }

  async listBundles(packageName: string, editId: string, signal?: AbortSignal): Promise<PlayBundle[]> {
    const pkg = validatePackageName(packageName)
    const data = await this.request<{ bundles?: Array<{ versionCode?: number, sha1?: string, sha256?: string }> }>(
      `${API_BASE}/${encodeURIComponent(pkg)}/edits/${encodeURIComponent(editId)}/bundles`,
      { method: 'GET', signal },
      pkg,
    )
    return (data?.bundles ?? [])
      .filter(row => Number.isSafeInteger(Number(row.versionCode)))
      .map(row => ({
        versionCode: Number(row.versionCode),
        ...(row.sha1 ? { sha1: String(row.sha1) } : {}),
        ...(row.sha256 ? { sha256: String(row.sha256) } : {}),
      }))
  }

  async uploadBundle(packageName: string, editId: string, aabBytes: Uint8Array, signal?: AbortSignal): Promise<PlayBundle> {
    const pkg = validatePackageName(packageName)
    const data = await this.request<{ versionCode?: number, sha1?: string, sha256?: string }>(
      `${UPLOAD_BASE}/${encodeURIComponent(pkg)}/edits/${encodeURIComponent(editId)}/bundles?uploadType=media`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(aabBytes),
        signal,
      },
      pkg,
    )
    const versionCode = Number(data?.versionCode)
    if (!Number.isSafeInteger(versionCode) || versionCode <= 0) {
      throw new GooglePlayError({
        code: 'api-error',
        severity: 'error',
        message: `Google Play bundle upload did not return a valid versionCode for ${pkg}.`,
        remediation: 'Verify the uploaded file is a valid signed Android App Bundle (.aab).',
      })
    }

    return {
      versionCode,
      ...(data?.sha1 ? { sha1: String(data.sha1) } : {}),
      ...(data?.sha256 ? { sha256: String(data.sha256) } : {}),
    }
  }

  async uploadDeobfuscationFile(
    packageName: string,
    editId: string,
    versionCode: number,
    mappingBytes: Uint8Array,
    type: 'proguard' | 'nativeCode' = 'proguard',
    signal?: AbortSignal,
  ): Promise<void> {
    const pkg = validatePackageName(packageName)
    await this.request(
      `${UPLOAD_BASE}/${encodeURIComponent(pkg)}/edits/${encodeURIComponent(editId)}/apks/${versionCode}/deobfuscationFiles/${type}?uploadType=media`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(mappingBytes),
        signal,
      },
      pkg,
    )
  }

  async listTracks(packageName: string, editId: string, signal?: AbortSignal): Promise<PlayTrack[]> {
    const pkg = validatePackageName(packageName)
    const data = await this.request<{ tracks?: PlayTrack[] }>(
      `${API_BASE}/${encodeURIComponent(pkg)}/edits/${encodeURIComponent(editId)}/tracks`,
      { method: 'GET', signal },
      pkg,
    )
    return (data?.tracks ?? []).map(t => ({
      track: String(t.track),
      releases: Array.isArray(t.releases) ? t.releases : [],
    }))
  }

  async updateTrack(
    packageName: string,
    editId: string,
    track: string,
    releases: readonly PlayTrackRelease[],
    signal?: AbortSignal,
  ): Promise<PlayTrack> {
    const pkg = validatePackageName(packageName)
    const data = await this.request<PlayTrack>(
      `${API_BASE}/${encodeURIComponent(pkg)}/edits/${encodeURIComponent(editId)}/tracks/${encodeURIComponent(track)}`,
      {
        method: 'PUT',
        body: JSON.stringify({ track, releases }),
        signal,
      },
      pkg,
    )
    return {
      track: String(data?.track ?? track),
      releases: Array.isArray(data?.releases) ? data.releases : [...releases],
    }
  }

  async validateEdit(packageName: string, editId: string, signal?: AbortSignal): Promise<void> {
    const pkg = validatePackageName(packageName)
    await this.request(
      `${API_BASE}/${encodeURIComponent(pkg)}/edits/${encodeURIComponent(editId)}:validate`,
      { method: 'POST', body: JSON.stringify({}), signal },
      pkg,
    )
  }

  async commitEdit(
    packageName: string,
    editId: string,
    options: { changesNotSentForReview?: boolean, signal?: AbortSignal } = {},
  ): Promise<PlayEdit> {
    const pkg = validatePackageName(packageName)
    const query = options.changesNotSentForReview ? '?changesNotSentForReview=true' : ''
    const data = await this.request<{ id?: string, expiryTimeSeconds?: string }>(
      `${API_BASE}/${encodeURIComponent(pkg)}/edits/${encodeURIComponent(editId)}:commit${query}`,
      { method: 'POST', body: JSON.stringify({}), signal: options.signal },
      pkg,
    )
    return {
      id: String(data?.id ?? editId),
      expiryTimeSeconds: String(data?.expiryTimeSeconds ?? ''),
    }
  }

  async deleteEdit(packageName: string, editId: string, signal?: AbortSignal): Promise<void> {
    const pkg = validatePackageName(packageName)
    await this.request(
      `${API_BASE}/${encodeURIComponent(pkg)}/edits/${encodeURIComponent(editId)}`,
      { method: 'DELETE', signal },
      pkg,
    )
  }
}

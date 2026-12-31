import type { SocialApiErrorOptions } from '../errors'
import type {
  AuthoredPostPage,
  PostMetrics,
  PublishedPost,
  PublishPostInput,
  RemotePostRef,
  SocialDeletionDriver,
  SocialIdentityCredentials,
  SocialMetricsDriver,
  SocialPublishingDriver,
  TimelineQuery,
  TimelineResult,
} from '../types'
import { outboundUrlProblem } from '@stacksjs/security'
import { checkSchedule, validReference } from '../publication'
import { apiFailure, SocialApiError } from '../errors'
import { fetchPostImage, rejectPostVideo, resolvePostImage } from '../media'
import { createS256Proof } from '../pkce'
import { exceedsLimit, limitAltText } from '../text'

/**
 * The `LinkedIn-Version` sent unless a driver is given another.
 *
 * LinkedIn publishes a version every month and retires each one a year
 * later. A retired version is answered with an error, so every LinkedIn call
 * fails at once: the previous default, 202405, had been retired since May
 * 2025. A test fails two months before this one is retired, while there is
 * still time to move.
 */
export const LINKEDIN_API_VERSION = '202611'

/** When LinkedIn retires a `YYYYMM` version: a year on, mid-month. */
export function linkedInVersionSunset(version: string): Date {
  const year = Number(version.slice(0, 4))
  const month = Number(version.slice(4, 6))
  return new Date(Date.UTC(year + 1, month - 1, 15))
}

/**
 * The version to send. One that is configured is honoured unless LinkedIn
 * has already retired it: a stale line left in configuration would otherwise
 * break every LinkedIn call with no hint as to why.
 */
export function resolveLinkedInVersion(wanted: unknown, nowMs: number = Date.now()): string {
  const version = String(wanted ?? '').trim()
  if (!/^\d{6}$/.test(version)) return LINKEDIN_API_VERSION

  return linkedInVersionSunset(version).getTime() > nowMs ? version : LINKEDIN_API_VERSION
}

/** Images LinkedIn takes in one multi-image post. */
export const LINKEDIN_MAX_IMAGES = 20
/** LinkedIn's limit for an image's alt text. */
export const LINKEDIN_MAX_ALT_TEXT = 4086

/**
 * The Page roles that may post as the organization. LinkedIn's Posts API
 * grants `w_organization_social` to these; its access-control page spells the
 * content role `CONTENT_ADMINISTRATOR` and the Posts page `CONTENT_ADMIN`, so
 * both are accepted.
 */
export const LINKEDIN_POSTING_ROLES: readonly string[] = ['ADMINISTRATOR', 'DIRECT_SPONSORED_CONTENT_POSTER', 'CONTENT_ADMINISTRATOR', 'CONTENT_ADMIN']

/** A company Page the signed-in member may post for. */
export interface LinkedInOrganization {
  /** `urn:li:organization:{id}`: publish with it as the identity's `did`. */
  urn: string
  id: string
  /** The member's role on the Page. */
  role: string
  /** The Page's name, when LinkedIn gives it. */
  name?: string
}

/**
 * `x-restli-protocol-version`: the Rest.li wire protocol LinkedIn's API speaks.
 *
 * Not its API version. `linkedin-version` is the dated one, it is configurable
 * per driver, and it is the one in question in stacksjs/stacks#2859. This has
 * been 2.0.0 throughout and goes on every request, so it is defined once rather
 * than at each of the three call sites.
 */
const RESTLI_PROTOCOL_VERSION = '2.0.0'

/** One post in a Social Metadata answer: reactions by type, and comments. */
interface LinkedInSocialMetadata {
  reactionSummaries?: Record<string, { reactionType?: string, count?: number } | undefined>
  commentSummary?: { count?: number, topLevelCount?: number }
}

export class LinkedInApiError extends SocialApiError {
  constructor(message: string, status: number, body: string, options: SocialApiErrorOptions = {}) {
    super('linkedin', message, status, body, options)
    this.name = 'LinkedInApiError'
  }

  get isAuthError(): boolean {
    return this.status === 401 || this.status === 403
  }
}

export interface LinkedInDriverOptions {
  /**
   * Monthly REST API version header, e.g. `202611`. A retired one is
   * replaced by {@link LINKEDIN_API_VERSION}.
   */
  apiVersion?: string
  authBase?: string
  apiBase?: string
}

export interface LinkedInAuthUrlInput {
  clientId: string
  redirectUrl: string
  scopes: string[]
  state: string
}

export interface LinkedInTokenExchangeInput {
  clientId: string
  clientSecret: string
  redirectUrl: string
  code: string
}

export interface LinkedInNativeTokenExchangeInput {
  clientId: string
  redirectUrl: string
  code: string
  codeVerifier: string
}

function linkedInAuthorizationParams(input: LinkedInAuthUrlInput): URLSearchParams {
  return new URLSearchParams({
    response_type: 'code',
    client_id: input.clientId,
    redirect_uri: input.redirectUrl,
    scope: input.scopes.join(' '),
    state: input.state,
  })
}

function requireNativeLoopback(redirectUrl: string): void {
  // Check the spelling as well as the parsed URL. URL normalizes shorthand
  // IPv4 and IPv6 before exposing the hostname.
  const literal = /^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?]|$)/i
  const parsed = URL.parse(redirectUrl)
  if (!parsed || parsed.port === '0' || !literal.test(redirectUrl) || /[\s#\\]/.test(redirectUrl))
    throw new Error('LinkedIn native OAuth requires an HTTP or HTTPS loopback redirect on 127.0.0.1 or [::1].')
}

export interface LinkedInTokenResponse {
  accessToken: string
  expiresIn?: number
  scope?: string
  /** Present only when the app is enrolled in LinkedIn's refresh-token program. */
  refreshToken?: string
  refreshTokenExpiresIn?: number
}

export interface LinkedInRefreshInput {
  clientId: string
  clientSecret?: string
  refreshToken: string
}

export interface LinkedInProfile {
  /** OpenID subject — the member id used to build `urn:li:person:{sub}`. */
  sub: string
  name?: string
  picture?: string
}

/**
 * Publishing driver for LinkedIn member shares.
 *
 * Auth is OAuth 2.0 (authorization code). Posting uses the versioned REST
 * `/rest/posts` endpoint with the `w_member_social` scope. Unlike Bluesky,
 * LinkedIn has no app-password, so a token is always obtained via OAuth (or
 * pasted in from a prior OAuth grant).
 */
export class LinkedInPublishingDriver implements SocialPublishingDriver, SocialDeletionDriver, SocialMetricsDriver {
  readonly provider: 'linkedin' = 'linkedin'
  characterLimit = 3000
  /** Images attached per post. LinkedIn's own ceiling; an app may lower it. */
  maxImages: number = LINKEDIN_MAX_IMAGES
  /** Downloads an image given by address. Guarded against private addresses; replace it in a test. */
  fetchImage: typeof fetchPostImage = fetchPostImage

  /** Access-control entries read per request when listing Pages. */
  organizationPageSize = 100

  protected apiVersion: string
  protected authBase: string
  protected apiBase: string

  constructor(options: LinkedInDriverOptions = {}) {
    this.apiVersion = resolveLinkedInVersion(options.apiVersion)
    this.authBase = options.authBase || 'https://www.linkedin.com'
    this.apiBase = options.apiBase || 'https://api.linkedin.com'
  }

  /** Build the consent URL the member is redirected to. */
  getAuthUrl(input: LinkedInAuthUrlInput): string {
    return `${this.authBase}/oauth/v2/authorization?${linkedInAuthorizationParams(input)}`
  }

  /** Prepare system-browser consent for a LinkedIn app with native PKCE enabled. */
  async createNativeAuthorization(input: LinkedInAuthUrlInput): Promise<{ url: string, codeVerifier: string }> {
    requireNativeLoopback(input.redirectUrl)
    const { codeVerifier, codeChallenge } = await createS256Proof()
    const query = linkedInAuthorizationParams(input)
    query.set('code_challenge', codeChallenge)
    query.set('code_challenge_method', 'S256')
    return { url: `${this.authBase}/oauth/native-pkce/authorization?${query}`, codeVerifier }
  }

  /** Exchange an authorization code for a member access token. */
  async exchangeCode(input: LinkedInTokenExchangeInput): Promise<LinkedInTokenResponse> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: input.redirectUrl,
      client_id: input.clientId,
      client_secret: input.clientSecret,
    })

    return this.tokenRequest(body, 'LinkedIn did not return an access token.')
  }

  /** Exchange the code with the verifier saved alongside the callback state. */
  async exchangeNativeCode(input: LinkedInNativeTokenExchangeInput): Promise<LinkedInTokenResponse> {
    requireNativeLoopback(input.redirectUrl)
    if (!/^[A-Z0-9._~-]{43,128}$/i.test(input.codeVerifier))
      throw new Error('LinkedIn native OAuth requires the original PKCE code verifier.')
    if (!input.code.trim()) throw new Error('LinkedIn did not return an authorization code.')

    return this.tokenRequest(new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: input.redirectUrl,
      client_id: input.clientId,
      code_verifier: input.codeVerifier,
    }), 'LinkedIn did not return an access token.')
  }

  /**
   * Mint a fresh access token from a stored refresh token. LinkedIn issues
   * refresh tokens only to apps in its refresh-token program; without one, an
   * expired connection has to be made again.
   */
  async refreshAccessToken(input: LinkedInRefreshInput): Promise<LinkedInTokenResponse> {
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: input.refreshToken,
      client_id: input.clientId,
    })
    if (input.clientSecret) body.set('client_secret', input.clientSecret)
    return this.tokenRequest(body, 'LinkedIn did not return a refreshed access token.')
  }

  protected async tokenRequest(body: URLSearchParams, missing: string): Promise<LinkedInTokenResponse> {
    const payload = await this.request<{
      access_token?: string
      expires_in?: number
      scope?: string
      refresh_token?: string
      refresh_token_expires_in?: number
    }>(`${this.authBase}/oauth/v2/accessToken`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    })

    if (!payload.access_token) {
      throw new LinkedInApiError(missing, 400, JSON.stringify(payload))
    }

    return {
      accessToken: payload.access_token,
      expiresIn: payload.expires_in,
      scope: payload.scope,
      refreshToken: payload.refresh_token,
      refreshTokenExpiresIn: payload.refresh_token_expires_in,
    }
  }

  /** Resolve the member profile (OpenID Connect `userinfo`). */
  async getProfile(accessToken: string): Promise<LinkedInProfile> {
    if (!accessToken) throw new Error('LinkedIn access token is required.')

    const payload = await this.request<{ sub: string, name?: string, picture?: string }>(
      `${this.apiBase}/v2/userinfo`,
      { headers: { authorization: `Bearer ${accessToken}` } },
    )

    if (!payload.sub) {
      throw new LinkedInApiError('LinkedIn profile is missing a subject id.', 400, JSON.stringify(payload))
    }

    return { sub: payload.sub, name: payload.name, picture: payload.picture }
  }

  /**
   * Upload one image through the versioned Images API and return its
   * `urn:li:image:...` id: `initializeUpload` for an upload URL, then a PUT
   * of the bytes. `owner` is the author URN (`urn:li:person:{sub}`).
   */
  async uploadImage(accessToken: string, owner: string, bytes: Uint8Array, mimeType?: string): Promise<string> {
    const initialized = await this.request<{ value?: { uploadUrl?: string, image?: string } }>(
      `${this.apiBase}/rest/images?action=initializeUpload`,
      {
        method: 'POST',
        headers: {
          'authorization': `Bearer ${accessToken}`,
          'content-type': 'application/json',
          'linkedin-version': this.apiVersion,
          'x-restli-protocol-version': RESTLI_PROTOCOL_VERSION,
        },
        body: JSON.stringify({ initializeUploadRequest: { owner } }),
      },
    )

    const uploadUrl = initialized.value?.uploadUrl
    const image = initialized.value?.image
    if (!uploadUrl || !validReference(image)) {
      throw new LinkedInApiError('LinkedIn did not return an image upload URL.', 400, JSON.stringify(initialized))
    }

    const parsedUpload = URL.parse(uploadUrl)
    const apiOrigin = URL.parse(this.apiBase)?.origin
    const sameOriginAsApi = Boolean(parsedUpload && apiOrigin && parsedUpload.origin === apiOrigin)
    if (!parsedUpload || parsedUpload.username || parsedUpload.password || (!sameOriginAsApi && outboundUrlProblem(uploadUrl))) {
      throw new LinkedInApiError('LinkedIn returned an unsafe image upload URL.', 502, JSON.stringify(initialized))
    }

    const upload = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'authorization': `Bearer ${accessToken}`, 'content-type': mimeType || 'image/jpeg' },
      body: new Uint8Array(bytes),
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
    })

    if (!upload.ok) {
      const text = await upload.text().catch(() => '')
      throw new LinkedInApiError(...apiFailure('LinkedIn image upload', upload, text))
    }

    return image
  }

  /**
   * Publish a member share: text, with one image (`content.media`), two or
   * more (`content.multiImage`), or an article link card. `content` holds one
   * of these, so images win over a link card, as on Bluesky.
   */
  async publish(identity: SocialIdentityCredentials, post: PublishPostInput): Promise<PublishedPost> {
    checkSchedule(post.scheduledAt)
    rejectPostVideo(post, 'LinkedIn')
    if (!identity.accessToken) throw new Error('LinkedIn access token is missing for this identity.')

    // `did` carries the author URN: the member (urn:li:person:{sub}), or a
    // company Page from listOrganizations() (urn:li:organization:{id}), which
    // needs the w_organization_social scope. The author owns the images too.
    const author = identity.did
    if (!author) throw new Error('LinkedIn author URN is required to publish.')

    if (exceedsLimit('linkedin', post.text, this.characterLimit)) {
      throw new Error(`LinkedIn posts must be ${this.characterLimit} characters or fewer.`)
    }

    const images: Array<{ id: string, altText?: string }> = []

    for (const item of (post.media ?? []).slice(0, this.maxImages)) {
      const image = await resolvePostImage(item, url => this.fetchImage(url))
      if (!image) continue

      const id = await this.uploadImage(identity.accessToken, author, image.bytes, image.mimeType)
      const altText = item.altText?.trim()
      images.push({ id, ...(altText ? { altText: limitAltText(altText, LINKEDIN_MAX_ALT_TEXT) } : {}) })
    }

    const record: Record<string, unknown> = {
      author,
      commentary: escapeLinkedInText(post.text),
      visibility: 'PUBLIC',
      distribution: {
        feedDistribution: 'MAIN_FEED',
        targetEntities: [],
        thirdPartyDistributionChannels: [],
      },
      lifecycleState: 'PUBLISHED',
      isReshareDisabledByAuthor: false,
    }

    const warnings: string[] = []
    if (images.length && post.external)
      warnings.push('LinkedIn published the attached images and omitted the link card.')

    if (images.length === 1) {
      record.content = { media: images[0] }
    }
    else if (images.length > 1) {
      record.content = { multiImage: { images } }
    }
    else if (post.external) {
      const article: Record<string, unknown> = {
        source: post.external.uri,
        title: post.external.title,
        description: post.external.description || '',
      }

      if (post.external.thumb?.bytes?.length) {
        try {
          article.thumbnail = await this.uploadImage(identity.accessToken, author, post.external.thumb.bytes, post.external.thumb.mimeType)
        }
        catch {
          warnings.push('LinkedIn did not take the link card\'s picture, so the card went out without it.')
        }
      }

      record.content = { article }
    }

    const response = await fetch(`${this.apiBase}/rest/posts`, {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${identity.accessToken}`,
        'content-type': 'application/json',
        'linkedin-version': this.apiVersion,
        'x-restli-protocol-version': RESTLI_PROTOCOL_VERSION,
      },
      body: JSON.stringify(record),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    })

    const text = await response.text()

    if (!response.ok) {
      throw new LinkedInApiError(...apiFailure('LinkedIn API', response, text))
    }

    // The created post URN comes back in a response header, not the body.
    const uri = response.headers.get('x-restli-id')
      || response.headers.get('x-linkedin-id')
      || ''

    if (!validReference(uri))
      throw new LinkedInApiError('LinkedIn did not return a post id. Check the account before retrying.', 400, '')

    return {
      provider: this.provider,
      uri,
      url: uri ? `https://www.linkedin.com/feed/update/${uri}` : undefined,
      ...(warnings.length ? { warnings } : {}),
    }
  }

  /**
   * Comment on a published share as this member or organization.
   * Keep this write separate from publish(): the post already exists even
   * when the comment is refused or its acknowledgement is lost.
   *
   * Returns the comment ID, or null if LinkedIn accepted the comment without one.
   */
  async createComment(identity: SocialIdentityCredentials, postUrn: string, text: string): Promise<string | null> {
    if (!identity.accessToken) throw new Error('LinkedIn access token is missing for this identity.')

    const actor = identity.did
    if (!actor || !/^urn:li:(?:person:[\w-]{1,128}|organization(?:Brand)?:[0-9]{1,32})$/.test(actor))
      throw new Error('A LinkedIn author URN for a member or organization is required to comment.')

    const object = postUrn.trim()
    if (!/^urn:li:(?:share|ugcPost):[0-9]{1,32}$/.test(object))
      throw new Error('A LinkedIn share or UGC post URN is required to comment.')

    const message = text.trim()
    if (!message) throw new Error('LinkedIn comment text is required.')

    const response = await fetch(`${this.apiBase}/rest/socialActions/${encodeURIComponent(object)}/comments`, {
      method: 'POST',
      headers: {
        'authorization': `Bearer ${identity.accessToken}`,
        'content-type': 'application/json',
        'linkedin-version': this.apiVersion,
        'x-restli-protocol-version': RESTLI_PROTOCOL_VERSION,
      },
      body: JSON.stringify({ actor, object, message: { text: message } }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })

    if (!response.ok) {
      throw new LinkedInApiError(...apiFailure('LinkedIn comment', response, await response.text().catch(() => '')))
    }

    const header = response.headers.get('x-restli-id')

    if (header && /^[0-9]{1,32}$/.test(header)) {
      await response.body?.cancel().catch(() => {})
      return header
    }

    const data = await response.json().catch(() => null) as { id?: string } | null
    return typeof data?.id === 'string' && /^[0-9]{1,32}$/.test(data.id) ? data.id : null
  }

  // LinkedIn does not expose a personal home timeline under `w_member_social`.
  async timeline(_identity: SocialIdentityCredentials, _query: TimelineQuery = {}): Promise<TimelineResult> {
    return { items: [] }
  }

  /**
   * One page of the member's own posts via the Posts API author finder.
   *
   * LinkedIn gates this finder behind `r_member_social`, which is granted only
   * to approved partners — publishing needs just `w_member_social`. A rejection
   * is therefore the norm rather than a bug, so it is translated into a message
   * that names the missing permission instead of surfacing a bare 403.
   */
  async listAuthoredPosts(
    identity: SocialIdentityCredentials,
    query: TimelineQuery = {},
  ): Promise<AuthoredPostPage> {
    if (!identity.accessToken) throw new Error('LinkedIn access token is missing for this identity.')
    // `did` carries the author URN, a member's or a company Page's.
    const author = identity.did
    if (!author) throw new Error('LinkedIn author URN is required to list posts.')

    const permission = author.startsWith('urn:li:organization:') ? 'r_organization_social' : 'r_member_social'

    const count = Math.min(Math.max(query.limit || 50, 1), 100)
    const start = Number(query.cursor || 0) || 0
    const url = new URL(`${this.apiBase}/rest/posts`)
    url.searchParams.set('q', 'author')
    url.searchParams.set('author', author)
    url.searchParams.set('count', String(count))
    url.searchParams.set('start', String(start))

    let payload: { elements?: Array<{ id?: string, commentary?: string, createdAt?: number }>, paging?: { total?: number } }

    try {
      payload = await this.request(url.toString(), {
        headers: {
          'authorization': `Bearer ${identity.accessToken}`,
          'linkedin-version': this.apiVersion,
          'x-restli-protocol-version': RESTLI_PROTOCOL_VERSION,
        },
      })
    }
    catch (error) {
      if (error instanceof LinkedInApiError && (error.status === 401 || error.status === 403)) {
        throw new LinkedInApiError(
          `LinkedIn will not list this account's posts - the Posts author finder needs the ${permission} permission, which this app does not hold.`,
          error.status,
          error.body,
          error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs },
        )
      }

      throw error
    }

    const elements = payload.elements || []
    const posts = elements.filter(element => element?.id).map(element => ({
      uri: String(element.id),
      text: element.commentary,
      postedAt: element.createdAt ? new Date(element.createdAt).toISOString() : undefined,
      url: `https://www.linkedin.com/feed/update/${element.id}`,
    }))

    const total = payload.paging?.total
    const hasMore = elements.length === count && (typeof total !== 'number' || start + count < total)
    return {
      // Offset paging: a short page or reaching total means the history ended.
      cursor: hasMore ? String(start + count) : undefined,
      posts,
    }
  }

  /**
   * Reactions and comments for any number of posts, 20 to a request
   * (Social Metadata, `GET /rest/socialMetadata?ids=List(...)`). `likes` is
   * every reaction together (like, celebrate, support and the rest) and
   * `replies` counts comments with their replies. LinkedIn gives an app no
   * reposts or views for these.
   *
   * Reading them needs r_organization_social_feed for a company Page's posts,
   * or r_member_social_feed for a member's, which LinkedIn grants only to
   * select developers. Without it the call fails with that said. A post that
   * is gone is left out (stacksjs/stacks#3379).
   */
  async metrics(identity: SocialIdentityCredentials, uris: string[]): Promise<PostMetrics[]> {
    if (!identity.accessToken) throw new Error('LinkedIn access token is missing for this identity.')

    const permission = String(identity.did || '').startsWith('urn:li:organization:') ? 'r_organization_social_feed' : 'r_member_social_feed'
    const wanted = [...new Set(uris.map(uri => String(uri || '').trim()).filter(Boolean))]

    const metrics: PostMetrics[] = []

    for (let start = 0; start < wanted.length; start += 20) {
      const chunk = wanted.slice(start, start + 20)
      // Rest.li 2.0: each URN encoded inside List(...), the list itself not.
      const url = `${this.apiBase}/rest/socialMetadata?ids=List(${chunk.map(urn => encodeURIComponent(urn)).join(',')})`
      let payload: { results?: Record<string, LinkedInSocialMetadata> }

      try {
        payload = await this.request(url, {
          headers: {
            'authorization': `Bearer ${identity.accessToken}`,
            'linkedin-version': this.apiVersion,
            'x-restli-protocol-version': RESTLI_PROTOCOL_VERSION,
          },
        })
      }
      catch (error) {
        if (error instanceof LinkedInApiError && error.status === 403) {
          throw new LinkedInApiError(
            `LinkedIn will not show this account's reactions and comments - that needs the ${permission} permission, which this app does not hold.`,
            error.status,
            error.body,
            error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs },
          )
        }

        throw error
      }

      const results = payload.results || {}

      for (const urn of chunk) {
        const entry = results[urn] ?? results[encodeURIComponent(urn)]
        if (!entry) continue

        const likes = Object.values(entry.reactionSummaries || {}).reduce((total, reaction) => total + (Number(reaction?.count) || 0), 0)
        metrics.push({
          uri: urn,
          likes,
          ...(typeof entry.commentSummary?.count === 'number' ? { replies: entry.commentSummary.count } : {}),
        })
      }
    }

    return metrics
  }

  /**
   * The company Pages the signed-in member may post for: the approved roles
   * in {@link LINKEDIN_POSTING_ROLES}, from the organization access-control
   * finder, each with its name when LinkedIn gives it (stacksjs/stacks#3373).
   *
   * Listing needs `rw_organization_admin` (or `r_organization_admin`), and
   * posting as a Page needs `w_organization_social`; ask for them in
   * {@link getAuthUrl}'s scopes. Publish as a Page by giving its `urn` as the
   * identity's `did`.
   */
  async listOrganizations(accessToken: string): Promise<LinkedInOrganization[]> {
    if (!accessToken) throw new Error('LinkedIn access token is required to list organizations.')

    const headers = {
      'authorization': `Bearer ${accessToken}`,
      'linkedin-version': this.apiVersion,
      'x-restli-protocol-version': RESTLI_PROTOCOL_VERSION,
    }

    type AclPage = {
      elements?: Array<{ role?: string, state?: string, organizationTarget?: string, organization?: string }>
      paging?: { start?: number, count?: number, total?: number }
    }

    const found = new Map<string, LinkedInOrganization>()
    const count = Math.max(1, this.organizationPageSize)
    // Bounded, so a total that never arrives cannot keep this going.
    for (let start = 0, pages = 0; pages < 50; start += count, pages++) {
      const url = new URL(`${this.apiBase}/rest/organizationAcls`)
      url.searchParams.set('q', 'roleAssignee')
      url.searchParams.set('state', 'APPROVED')
      url.searchParams.set('start', String(start))
      url.searchParams.set('count', String(count))

      let page: AclPage

      try {
        page = await this.request<AclPage>(url.toString(), { headers })
      }
      catch (error) {
        if (error instanceof LinkedInApiError && (error.status === 401 || error.status === 403)) {
          throw new LinkedInApiError(
            'LinkedIn will not list this member\'s Pages - that needs the rw_organization_admin (or r_organization_admin) permission, which this token does not hold.',
            error.status,
            error.body,
          )
        }

        throw error
      }

      const elements = page.elements || []

      for (const element of elements) {
        const urn = element.organizationTarget || element.organization
        const role = element.role || ''
        if (!urn?.startsWith('urn:li:organization:') || !LINKEDIN_POSTING_ROLES.includes(role) || found.has(urn))
          continue

        found.set(urn, { urn, id: urn.slice('urn:li:organization:'.length), role })
      }

      const total = page.paging?.total
      if (elements.length < count || (typeof total === 'number' && start + count >= total))
        break
    }

    const organizations = [...found.values()]

    for (const organization of organizations) {
      // The name is a nicety: a Page LinkedIn will not describe is still listed.
      const name = await this.request<{ localizedName?: string }>(
        `${this.apiBase}/rest/organizations/${encodeURIComponent(organization.id)}`,
        { headers },
      ).then(details => details.localizedName, () => undefined)
      if (name) organization.name = name
    }

    return organizations
  }

  /**
   * Permanently delete one member share by its post URN. Deleting needs only
   * `w_member_social`, the same scope publishing uses.
   */
  async deletePost(identity: SocialIdentityCredentials, ref: RemotePostRef): Promise<void> {
    if (!identity.accessToken) throw new Error('LinkedIn access token is missing for this identity.')

    const urn = String(ref.uri || '').trim()
    if (!urn) throw new Error('A LinkedIn post URN is required to delete a post.')

    const response = await fetch(`${this.apiBase}/rest/posts/${encodeURIComponent(urn)}`, {
      method: 'DELETE',
      headers: {
        'authorization': `Bearer ${identity.accessToken}`,
        'linkedin-version': this.apiVersion,
        'x-restli-protocol-version': RESTLI_PROTOCOL_VERSION,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    })

    // 404 means it is already gone — the desired end state either way.
    if (!response.ok && response.status !== 404) {
      const text = await response.text().catch(() => '')
      throw new LinkedInApiError(...apiFailure('LinkedIn API', response, text))
    }
  }

  protected async request<T>(url: string, init: RequestInit): Promise<T> {
    const response = await fetch(url, { redirect: 'error', ...init, signal: init.signal ?? AbortSignal.timeout(30_000) })
    const text = await response.text()

    if (!response.ok) {
      throw new LinkedInApiError(...apiFailure('LinkedIn API', response, text))
    }

    return text ? JSON.parse(text) as T : {} as T
  }
}

/**
 * Escape the reserved characters of LinkedIn's "little text" commentary format
 * so the literal text renders as typed. Without this, characters like `(` `)`
 * `@` cause the share to be rejected with a 400.
 *
 * A hashtag is the exception: `#word` is itself an element of the format, so
 * escaping its `#` turned every hashtag into plain text. A `#` that does not
 * start a word (as in "issue # 4", "#1" or "C#") is still escaped.
 */
export function escapeLinkedInText(text: string): string {
  return text.replace(/[\\|{}@[\]()<>#*_~]/g, (char, offset: number) => {
    if (char === '#' && startsHashtag(text, offset)) return char

    return `\\${char}`
  })
}

function startsHashtag(text: string, offset: number): boolean {
  const before = offset === 0 ? '' : text[offset - 1]!
  if (before && /[\p{L}\p{N}_#&/]/u.test(before)) return false

  const word = /^[\p{L}\p{N}_]+/u.exec(text.slice(offset + 1))?.[0]
  // A tag needs a letter: "#1" is a number, not a hashtag.
  return Boolean(word && /\p{L}/u.test(word))
}

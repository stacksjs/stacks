# Social Sign-In, OAuth Flow State, Handoff, Publishing Drivers, and Metrics Reference

## Contents
- [Social sign-in providers and `StacksIssuerProvider`](#social-sign-in-providers-and-stacksissuerprovider)
- [OAuth flow state (login CSRF) and session handoff](#oauth-flow-state-login-csrf-and-session-handoff)
- [Named publishing identities and drivers](#named-publishing-identities-and-drivers)
- [Polls, quotes, videos, comments, errors, and engagement metrics](#polls-quotes-videos-comments-errors-and-engagement-metrics)
- [Browser-session webviews, X DMs, and terminal consent](#browser-session-webviews-x-dms-and-terminal-consent)
- [Source and test evidence](#source-and-test-evidence)

## Social sign-in providers and `StacksIssuerProvider`

- **Registry:** `configuredSocialProviders`, `isSocialProviderConfigured`, `socialProvider` (Apple, Facebook, GitHub, Google, X). Render buttons from the registry rather than assuming `clientId`/`clientSecret`.
- **Provider interface (`AbstractProvider` / `ProviderInterface`):** `getAuthUrl`, `getAccessToken(code)`, `getUserByToken(token)`, `userFromToken`, `scopes`/`setScopes`, `with`, `setRedirectUrl`, `withState`, `getPkceVerifier`/`withCodeVerifier`. Registry descriptors flag `pkce` (X) and `nonce` (Apple).
- **Apple:** mints client-secret JWT from `teamId`/`keyId`/`privateKey` (no static client secret); cross-site `POST` callback (`form_post`, cannot be GET-only). Meta Graph API version is centralized in `meta-graph.ts`.
- **Another Stacks app (`StacksIssuerProvider`):** construct directly with `{ issuer, clientId, clientSecret, redirectUrl, scopes, resource, userInfoUrl }`. Uses Authorization Code + S256 PKCE (`getPkceVerifier()` / `withCodeVerifier()`) + `client_secret_basic`. `getTokens(code)` keeps refresh tokens, `refreshTokens(rt)` rotates, `revokeToken(rt)` unlinks (RFC 7009), `getClaims(token)` / `getUserByToken(token)` read `oauthUserInfoResponse` keyed by pairwise `sub`. Only boolean `email_verified` counts as verified.

## OAuth flow state (login CSRF) and session handoff

- Start every flow with `issueOAuthFlow({ purpose, userId?, data?, ttlMs, bindBrowser?, challenge?, nonce?, cookie? })` -> `{ state, cookie, secret, nonce?, expiresAt }`. Stores only SHA-256 digests in `oauth_flows` (`buddy migrate`); cookie is `HttpOnly`, `stacks_oauth_*`, `SameSite=Lax` (or `None; Secure` for Apple `form_post`).
- On callback: `readOAuthFlowCookie(cookieHeader, state)` -> `consumeOAuthFlow(state, { purpose, browserSecret })` (single-use; mismatch never burns the real flow) -> always `clearOAuthFlowCookie(state, cookieOptions)`. Native clients bind via `challenge` (SHA-256 hex of verifier). Pass `nonce: true` with `with({ nonce })` and `getUserByToken(token, { nonce })` for OIDC. Tests: `useOAuthFlowStore(memoryOAuthFlowStore())`; `validateState()` remains for caller-managed state.
- Default routes: `GET /auth/{provider}` (optional same-origin `?redirect_to=/path`) and `GET|POST /auth/{provider}/callback` (`defaults/app/Actions/Auth/SocialRedirectAction.ts`, `SocialCallbackAction.ts`). Always link accounts through `resolveSocialSignIn` (`SocialUser.emailVerified`, refuses `'unverified-local-email'`); distinguish `ConfigException`/`InvalidStateException` from provider errors.
- **Google on a phone:** verify the app's token with `getUserByIdToken(idToken, { nonce })`. List the iOS/Android client ids under `services.google.nativeClientIds`; Google names them as the token's authorized party (`azp`), and any client not listed is refused.
- **Session handoff:** callback calls `createSessionHandoff(userId, { bindTo: 'cookie' })` (`@stacksjs/auth`) and returns `socialHandoffCodeRedirect(code, { redirectTo?, allowedHosts? })` (no-store 302 to `redirectTo#stx_handoff=<code>`). Browser `useAuth().completeSocialLogin()` strips fragment and POSTs to `POST /auth/handoff` (60s single-use, same browser; 2FA accounts get `{ requires_two_factor, challenge_token }` -> `verifyTwoFactorLogin()`). Native apps use `{ challenge }` + `{ code, verifier }`. Avoid legacy `socialHandoffRedirect` (`stx_auth` tokens in fragment). Use `isSafeHandoffTarget` and `socialHandoffFailureRedirect` (`?social_error=`).

## Named publishing identities and drivers

- `config/socials.ts` declares identities, platforms, and optional `defaultIdentity`. `resolveSocialCredentials` and platform resolvers read lazily via `SOCIALS_<IDENTITY>_<PLATFORM>_<FIELD>` (`envName`/`envSegment`).
- Drivers: Bluesky, X, LinkedIn, Mastodon, Instagram, Threads (`publishingDriver`, `toDriverIdentity`, `socialPublishTarget`, `publishAs(platform, post, identity?, env?)`; contracts `PublishPostInput`, `PublishedPost`, `SocialPublishingDriver`).
- Text limits & media: `countText` / `exceedsLimit` (`text.ts`: graphemes on Bluesky/Threads, weighted X count, Mastodon link/mention rules). Multi-image with alt text (X up to 4, carousels on Threads/Instagram, `multiImage` on LinkedIn). Remote image URLs download via `fetchPostImage` (outbound SSRF guard in `@stacksjs/security`; throws `PostImageError`; replaceable via driver `fetchImage` in tests).
- **Mastodon:** 3rd arg `(idempotencyKey, visibility, spoilerText, language)` + `instanceLimits()`.
- **Bluesky:** uploads `external.thumb` for link cards; 3rd arg `{ rkey }` from `blueskyRecordKey()` for idempotent retries; Unicode hashtags (`#café`, `#日本`); images drop link cards with warning; custom PDS auto-resolved via `resolveBlueskyService` from DID doc in `createSession`.
- **Instagram:** waits for media containers `FINISHED` (`containerTimeoutMs`, default 5m), JPEG-only images with alt text, paginates all Facebook Pages.
- **Threads:** text posts pass valid http(s) `external.uri` as `link_attachment` (images omit it with warning); `deletePost` (`threads_delete`, 100/day).
- **LinkedIn:** company Page posting when `did` (`memberUrn`) is `urn:li:organization` (`w_organization_social`); `listOrganizations(accessToken)` (`rw_organization_admin`); version defaults to `LINKEDIN_API_VERSION`. Non-fatal degradations appear in `PublishedPost.warnings`.

## Polls, quotes, videos, comments, errors, and engagement metrics

- **Mastodon polls & quotes:** check `instanceLimits().poll` (`publish(..., { poll: { options, expiresIn, multiple?, hideTotals? } })`) and `instanceLimits().quotePosts` (`resolvePostId(identity, permalink)` with `read:search` -> `quotedStatusId`). Polls, quotes, and images are mutually exclusive on Mastodon.
- **Bluesky quotes & labels:** `resolveQuote(identity, permalinkOrAtUri)` returns `{ uri, cid }` -> pass as `quote` (may combine with images or card) and optional `selfLabels`.
- **Video (`PublishPostInput.video`):** Mastodon and Bluesky accept one MP4 (bytes, MIME, optional alt text/dimensions), waiting for server processing (reuse idempotency key / `rkey` on retry); other drivers reject before publishing.
- **First comments (LinkedIn & Instagram):** `createComment(identity, publishedPost.uri, text)` after saving the parent post (LinkedIn needs `w_member_social_feed`/`w_organization_social_feed`; Instagram needs Facebook User token + `instagram_manage_comments`). Never re-publish parent post on comment failure or blindly retry timed-out comments.
- **Errors (`errors.ts`, `publish-errors.ts`):** all driver errors (`BlueskyApiError`, `TwitterApiError`, ...) extend `SocialApiError` (`network`, `status`, `body`, `kind`, `reason`, `retryAfterMs`). `classifySocialError` sorts status/body (only `expired` requires re-auth; duplicate X post is 403; Meta 400 `"(#4) Application request limit reached"` classifies as `rate-limited`). `retryAfterMs` reads `Retry-After`, `x-rate-limit-reset`, `ratelimit-reset`, `x-ratelimit-reset`, and Meta `estimated_time_to_regain_access`.
- **Metrics:** check `supportsMetrics(driver)`, then `driver.metrics(identity, uris)` -> `PostMetrics` (`likes`, `reposts`, `replies`, `quotes`, `views`, `shares`; unreported counts are absent, deleted posts omitted). Batch sizes: Bluesky 25 (no views), Mastodon 40 (`GET /api/v1/statuses?id[]=`, fallback 1-by-1 <4.3; quotes >=4.5), Threads 1 (`/{id}/insights`, `threads_manage_insights`), Instagram 1 (`/{id}/insights`, `instagram_manage_insights`, adds `reach`/`saves`), LinkedIn 20 (`r_organization_social_feed` / `r_member_social_feed`), X 100 (`tweet.read`, billed per returned post - enforce app read budget).

## Browser-session webviews, X DMs, and terminal consent

- **Craft webview sessions (`>= 0.0.548`):** `SocialBrowserSessionDriver` (`isBrowserSessionDriver`), `openWebviewSession` / `WebviewSession` (`browser-session.ts`, `webview-automation.ts`), `createCraftWebviewHost(windowManager)` (always sets `untrustedContent: true` + validated named `dataStore`), `removeWebviewProfile(host, profile, holdStore)`. Challenge detection (`DEFAULT_CHALLENGE_RULES` + `extraChallengeRules`) stops automation, records `BrowserSessionHold`, focuses window for the human, and throws `BrowserSessionChallengeError` - never bypass challenges.
- **X DMs:** request `dm.read`/`dm.write` only when enabled. `TwitterPublishingDriver.listDirectMessageEvents(identity, { limit, cursor, conversationId })` expands sender only; `sendDirectMessage(identity, conversationId, text)` returns confirmed event ID. Permission refusals do not invalidate the token.
- **Terminal consent (`authorize.ts`):** currently supports X only (loopback callback, state, PKCE, `offline.access`).

## Source and test evidence

- Sources: `storage/framework/core/socials/src/{index,registry,abstract,flows,handoff,identities,publish,authorize,meta-graph,text,media,publish-errors,errors,browser-session,webview-automation}.ts`, `drivers/`.
- Tests: `registry`, `apple`, `session-handoff`, `oauth-flows`, `provider-flow-state`, `auth/tests/social-callback-flow`, `identities`, `publish`, `authorize`, `credentials-stay-out-of-output`, `meta-graph`, `publishing-drivers`, `text`, `publish-errors` (all `.test.ts`).

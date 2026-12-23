---
name: stacks-socials
description: Use for social sign-in (Apple/OAuth/PKCE/2FA) and social publishing drivers.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks Socials

Two separate surfaces in `@stacksjs/socials`: **social sign-in** (Apple, Facebook, GitHub, Google, X, and other Stacks OAuth issuers) and **named publishing** (Bluesky, X, LinkedIn, Mastodon, Instagram, Threads). A publishing identity never signs a user in, and a sign-in token is not automatically authorized to publish.

## Key Paths

- Core package: `storage/framework/core/socials/src/` (`registry.ts`, `flows.ts`, `handoff.ts`, `identities.ts`, `publish.ts`, `publish-errors.ts`, `drivers/`)
- Default auth callback actions: `storage/framework/defaults/app/Actions/Auth/{SocialRedirectAction,SocialCallbackAction}.ts`
- Config: `config/socials.ts` (`SOCIALS_<IDENTITY>_<PLATFORM>_<FIELD>`)

## Core Patterns

- **Sign-in buttons:** render from `configuredSocialProviders()` / `isSocialProviderConfigured()` / `socialProvider()` (never assume static `clientId`/`clientSecret`; Apple mints a JWT and uses a cross-site `POST` callback).
- **Login CSRF & session handoff:** every OAuth flow uses `issueOAuthFlow()` + `consumeOAuthFlow()` (`oauth_flows` table) and finishes via `createSessionHandoff()` + `socialHandoffCodeRedirect()` (`POST /auth/handoff`, redeemed by `useAuth().completeSocialLogin()`). Link accounts only via `resolveSocialSignIn` (refuses `'unverified-local-email'`).
- **Publishing:** declare identities in `config/socials.ts` and publish via `publishAs(platform, post, identity?, env?)` or `socialPublishTarget()`. Classify errors with `classifySocialError()` (all driver errors extend `SocialApiError` with `kind`, `reason`, `retryAfterMs`). Check `supportsMetrics(driver)` before `driver.metrics(identity, uris)`.

## When to Read References

- Open [references/providers-and-scheduling.md](references/providers-and-scheduling.md) for `StacksIssuerProvider`, full `issueOAuthFlow`/`consumeOAuthFlow`/OIDC `nonce` & 2FA handoff flow, per-network publishing rules (Bluesky PDS/`rkey`/quotes, Mastodon polls/quotes/video, Instagram/Threads/LinkedIn/X specifics), `SocialApiError` classification, engagement metrics batch limits, Craft `SocialBrowserSessionDriver`, X DMs, and test files.

## Gotchas

- Social OAuth state (`issueOAuthFlow` / `consumeOAuthFlow`) is single-use, browser-bound, and stored as a SHA-256 digest; callbacks hand off a 60s single-use code, never raw bearer/refresh tokens in the URL fragment (`avoid socialHandoffRedirect`).
- Never log or return raw OAuth access/refresh tokens in API responses or diagnostics.
- Drafting or reviewing social copy never authorizes `publishAs`, `deletePost`, credential writes, or consent flows - wait for explicit authorization.
- Only `kind === 'expired'` from `classifySocialError` requires re-authentication (e.g. a duplicate X post is HTTP 403; Meta rate limits return HTTP 400).
- Interactive terminal consent (`authorize.ts`) supports X only; Craft webview challenge detection (`BrowserSessionChallengeError`) must always pause for a human and never bypass challenges.
- Local driver tests verify request framing and error mapping, not live platform approvals or API billing quotas (X post lookups and DMs are billed per returned item).

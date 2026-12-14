# Enterprise Identity, Recovery Endpoints, and Remote MCP Auth

Disclosed reference for `stacks-auth`. Return to [SKILL.md](../SKILL.md) for the core workflow and rules.

## Contents

- Remote MCP authorization
- Token-only recovery endpoints
- Enterprise relying-party identity

## Remote MCP authorization

Use `oauthProtectedResourceMetadata` and `oauthProtectedResourceMetadataPath`
for RFC 9728 discovery, with the exact canonical resource URL as the audience.
The authorization server metadata advertises RFC 9207 issuer identification;
`handleOAuthAuthorizationPageRequest` and `handleOAuthAuthorizationConsentRequest`
include the provider issuer in success and error callbacks. Custom adapters using
`oauthAuthorizationConsentResponse` or `oauthAuthorizationRequestErrorResponse`
must pass `provider.issuer` too.

Opt in to RFC 7591 registration with `oauthProvider.dynamicRegistration`:
`{ endpoint?: string, allowedRedirectOrigins: ['https://client.example'] }`.
Origins must be explicit HTTPS origins. The native auth bundle mounts the endpoint
with bounded JSON, CSRF exemption for protocol clients and an IP quota. Custom
route registries can use `handleDynamicOAuthRegistration(provider, metadata)`
after the same bounded read and quota. Registration accepts only authorization
code / refresh grants, `none` or `client_secret_basic`, and exact validated
callback URIs. Anonymous clients have no account owner and no user access until
consent. It never fetches client-controlled URLs. CIMD and private_key_jwt are
not advertised.

Consent may include a `scope` form value containing a non-empty subset of the
requested scopes. `approvedScopes` on the native approval operation enforces
that subset within the authorization transaction. The native consent handler
can return `{ redirect_uri }` JSON for an authenticated first-party SPA that
explicitly sends `Accept: application/json`; ordinary forms still receive a 302.
The browser-bound opaque request, authenticated subject and CSRF policy still
apply. Never construct callback URLs or accept an identity from browser input.

Token and refresh requests retain RFC 8707 `resource` parameters. When supplied,
they must match the complete approved audience set; this provider does not
silently issue a broader token for a narrower resource request. Scope narrowing
continues to use the `scope` parameter. MCP resource servers use
`authorizeOAuthDelegatedToken` with their exact resource, audience, workspace,
required scopes and current subject eligibility. Delegated grants are not login
sessions. Real persistence and HTTP evidence lives in the OAuth code-store and
HTTP lifecycle fixtures, with discovery policy in `oauth-mcp-discovery.test.ts`.

For an application-rendered consent UI, use `createOAuthAuthorizationServer` from
`@stacksjs/auth`. Supply the resolved provider, local consent page, ordinary
server-authenticated identity callback and optional exact connection audience.
It owns bounded registration/token/revocation reads, opaque browser-bound consent,
selected permissions, discovery and subject-owned disconnect. Mount protocol
POST handlers with `parseBody(false)` and `skipCsrf()`; keep router login and CSRF
protection on consent and connection management. Do not duplicate these HTTP
boundaries in applications or accept a subject from client input.

Delegated OAuth bearers are not ordinary login credentials. `Auth.validateToken`,
`Auth.getUserFromToken`, `Auth.currentAccessToken` and `Auth.rotateToken` reject
them even while their grant is active. Generic `auth` middleware therefore does
not authenticate them. OAuth resource endpoints must explicitly use
`authorizeOAuthDelegatedToken` with the exact resource, audience, workspace and
required scopes. Ordinary refresh also refuses delegated refresh credentials;
use the OAuth token endpoint and the registered client's protocol authentication.

### Userinfo and pairwise subjects

The provider has no id_token. A relying party that signs people in with this
provider reads `oauthUserInfoResponse(request, { scopes, resource, audience,
workspaceId, isSubjectEligible, pairwiseSecret, claims })`: the same delegated
token checks as any protected resource, then `{ ...claims, sub }`. `sub` comes
from `pairwiseOAuthSubject(secret, clientId, subject)`, an HMAC that differs per
client so two relying parties cannot join records on it; keep its secret apart
from rotating app keys. `claims({ sub, subject, clientId, scopes })` releases
only what the granted scopes cover, and null answers 401. The socials
`StacksIssuerProvider` is the matching client.

## Token-only recovery endpoints

For high-entropy reset credentials, `mintPasswordResetToken()` returns `{ token, digest }`.
Store the digest in `password_resets.token`, never the plaintext.
Prefer `issuePasswordResetToken(email, { throttleMs?, expiresAt?, eligible? })` when
issuing for an existing account. It locks that account before checking its current
email, the synchronous application eligibility predicate and the saved throttle.
It considers all supported legacy email-case variants when throttling, and retires
them together when replacing the credential. `throttleMs: 0` disables throttling.
It atomically replaces the digest and returns `{ issued: true, token, userId, email }`
or `{ issued: false }`. The latter deliberately combines unknown, ineligible and
throttled accounts; recovery endpoints must keep their public response generic.
Only send the returned credential after issuance commits.
Treat its value as opaque. It is bound to the issuing account, so reassigning an
email address cannot let an old recovery reset the address's new account.
`consumePasswordResetToken(token, async claim => { ... })` locks the owner and token,
checks the stored expiry and consumes it in the same transaction as callback writes.
`claim` is `{ userId, email, hasExplicitExpiry }`; result is `{ consumed: false }` or
`{ consumed: true, value }`. Failures roll back the credential and account changes.
Use database work only in the callback, and send notifications after commit.
The credential is consumed before the callback, so it composes with
`revokeAccountCredentials(claim.userId)`. That sweep also removes any pending
password-reset links; changing a password must retire recovery credentials too.
The existing `passwordResets(email)` flow supports email-addressed bcrypt tokens.

## Enterprise relying-party identity

Use `@stacksjs/auth/enterprise-oidc` for signed OIDC callbacks with PKCE, state,
nonce, issuer, audience and JWKS verification. Use `@stacksjs/auth/enterprise-saml`
for signed SAML requests and strict signed Response + Assertion verification.
Keep each challenge in a native durable, browser-bound, one-use OAuth flow and
consume it before accepting a callback. These helpers return provider subject
identity only; they never assign roles or link a local account by email.

HQ.support uses operator-approved issuer/endpoint configuration. The OIDC helper
requires HTTPS endpoints on the issuer origin by default, plus client-secret-post
support. For a provider such as Amazon Cognito, set
`approvedEndpoints.authorizationEndpoint` and `approvedEndpoints.tokenEndpoint`
to the complete hosted URLs ending in `/oauth2/authorize` and `/oauth2/token`.
Discovery must match each configured URL exactly. Keep the pool's regional URL
as `issuer`. If the signing keys also use a separate origin, approve their exact
URL with `approvedEndpoints.jwksUri`. Leave approvals unset for endpoints that
follow the issuer-origin default.

For an application using the SAML subpath, install its optional peers directly:

```sh
bun add @node-saml/node-saml@^5.2.0 @xmldom/xmldom@^0.9.12 xml-crypto@^6.4.0
```

SAML requires persistent NameIDs, RSA-SHA256 and SHA256 digests, exact audience and
callback recipient, request correlation and bounded assertion lifetime. Provider
configuration and private keys belong to the operator, never login input.

Tests: `auth/tests/enterprise-oidc.test.ts` and `auth/tests/enterprise-saml.test.ts`.
They exercise signed fixtures and refusals, not live identity-provider readiness.
Deprovision workspace memberships and linked identities within that workspace;
a tenant administrator must not revoke another workspace's native credentials.

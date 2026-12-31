import { SAML, ValidateInResponseTo } from '@node-saml/node-saml'
import type { CacheProvider } from '@node-saml/node-saml'
import { parseEnterpriseSamlXml, verifiedEnterpriseSamlResponse } from './enterprise-saml-xml'

export interface EnterpriseSamlConfig {
  issuer: string
  entityId: string
  entryPoint: string
  callbackUrl: string
  idpCert: string
  privateKey: string
  publicCert: string
  /**
   * Only set `true` when the operator has verified this IdP exclusively emits
   * verified email addresses in its email attribute. Defaults to `false`.
   */
  trustedEmailVerification?: boolean
}
/** Keep this in a native one-use browser-bound flow, scoped to this provider. */
export interface EnterpriseSamlRequest { requestId: string, createdAt: number }
export interface EnterpriseSamlIdentity { issuer: string, subject: string, email: string | null, emailVerified: boolean }
const SAML_NS = 'urn:oasis:names:tc:SAML:2.0:assertion'
const PROTOCOL_NS = 'urn:oasis:names:tc:SAML:2.0:protocol'
const DS_NS = 'http://www.w3.org/2000/09/xmldsig#'
const PERSISTENT = 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent'
const AGE_MS = 300_000

function client(config: EnterpriseSamlConfig, request: EnterpriseSamlRequest) {
  for (const value of [config.entryPoint, config.callbackUrl]) {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new TypeError('SAML requires approved HTTPS endpoints.')
  }

  if (!config.issuer || !config.entityId || !config.idpCert || !config.privateKey || !config.publicCert || !/^_[a-f0-9-]{36}$/i.test(request.requestId) || !Number.isSafeInteger(request.createdAt) || request.createdAt > Date.now() || Date.now() - request.createdAt >= AGE_MS) throw new TypeError('SAML configuration or request is invalid.')

  let consumed = false
  // Cross-worker replay protection belongs to the native durable flow consumed
  // by the application before verification. This pinned cache adds protocol
  // request correlation, and never accepts another request/provider's ID.
  const cache: CacheProvider = {
    async saveAsync(key, value) { return key === request.requestId ? { value, createdAt: request.createdAt } : null },
    async getAsync(key) { return !consumed && key === request.requestId ? new Date(request.createdAt).toISOString() : null },
    async removeAsync(key) { if (key !== request.requestId || consumed) return null; consumed = true; return key },
    async consumeAsync(key) { if (key !== request.requestId || consumed) return null; consumed = true; return new Date(request.createdAt).toISOString() },
  }
  return new SAML({
    callbackUrl: config.callbackUrl, issuer: config.entityId, audience: config.entityId, entryPoint: config.entryPoint,
    idpIssuer: config.issuer, idpCert: config.idpCert, privateKey: config.privateKey, publicCert: config.publicCert,
    wantAssertionsSigned: true, wantAuthnResponseSigned: true, validateInResponseTo: ValidateInResponseTo.always,
    acceptedClockSkewMs: 0, maxAssertionAgeMs: AGE_MS, requestIdExpirationPeriodMs: AGE_MS,
    signatureAlgorithm: 'sha256', digestAlgorithm: 'sha256', identifierFormat: PERSISTENT,
    generateUniqueId: () => request.requestId, cacheProvider: cache,
  })
}

export function enterpriseSamlRequest(): EnterpriseSamlRequest { return { requestId: `_${crypto.randomUUID()}`, createdAt: Date.now() } }

export async function enterpriseSamlAuthorization(config: EnterpriseSamlConfig, relayState: string, request: EnterpriseSamlRequest): Promise<string> {
  return await client(config, request).getAuthorizeUrlAsync(relayState, undefined)
}

/** Caller must consume its native browser-bound flow before invoking this. */
export async function verifyEnterpriseSamlResponse(config: EnterpriseSamlConfig, encoded: string, request: EnterpriseSamlRequest): Promise<EnterpriseSamlIdentity> {
  if (!encoded || encoded.length > 250_000 || !/^[A-Za-z0-9+/=\r\n]+$/.test(encoded)) throw new TypeError('Invalid SAML response encoding.')

  const xml = Buffer.from(encoded, 'base64').toString('utf8')
  if (Buffer.byteLength(xml) > 128_000 || /<!DOCTYPE|<!ENTITY/i.test(xml)) throw new TypeError('SAML entities and oversized XML are not allowed.')

  const { profile, loggedOut } = await client(config, request).validatePostResponseAsync({ SAMLResponse: encoded })
  if (!profile || loggedOut || profile.issuer !== config.issuer || profile.nameIDFormat !== PERSISTENT || !profile.nameID) throw new TypeError('SAML identity is missing or not persistent.')
  // Node-SAML currently warns about Destination/Recipient mismatch. This
  // adapter makes them hard failures and reads only verified signed bytes.
  const received = parseEnterpriseSamlXml(xml)
  const verified = verifiedEnterpriseSamlResponse(xml, config.idpCert)
  const document = parseEnterpriseSamlXml(verified), root = document.documentElement!;
  if (!received.documentElement) throw new TypeError('SAML root is missing.')
  if (root.namespaceURI !== PROTOCOL_NS || root.localName !== 'Response' || root.getAttribute('Version') !== '2.0' || root.getAttribute('Destination') !== config.callbackUrl || root.getAttribute('InResponseTo') !== request.requestId) throw new TypeError('SAML response recipient or request does not match.')

  const assertions = Array.from(root.childNodes).filter(node => node.nodeType === 1 && (node as typeof root).localName === 'Assertion') as (typeof root)[]
  if (assertions.length !== 1 || assertions[0]!.namespaceURI !== SAML_NS || assertions[0]!.getAttribute('Version') !== '2.0') throw new TypeError('One SAML assertion is required.')

  const assertion = assertions[0]!
  const audience = assertion.getElementsByTagNameNS(SAML_NS, 'Audience')
  const confirmations = assertion.getElementsByTagNameNS(SAML_NS, 'SubjectConfirmation')
  const data = assertion.getElementsByTagNameNS(SAML_NS, 'SubjectConfirmationData')
  const conditions = assertion.getElementsByTagNameNS(SAML_NS, 'Conditions')
  const status = root.getElementsByTagNameNS(PROTOCOL_NS, 'StatusCode')
  if (audience.length !== 1 || audience[0]!.textContent !== config.entityId || confirmations.length !== 1 || confirmations[0]!.getAttribute('Method') !== 'urn:oasis:names:tc:SAML:2.0:cm:bearer' || data.length !== 1 || data[0]!.getAttribute('Recipient') !== config.callbackUrl || data[0]!.getAttribute('InResponseTo') !== request.requestId || conditions.length !== 1 || !conditions[0]!.getAttribute('NotOnOrAfter') || !data[0]!.getAttribute('NotOnOrAfter') || assertion.getElementsByTagNameNS(SAML_NS, 'AuthnStatement').length !== 1 || status.length !== 1 || status[0]!.getAttribute('Value') !== 'urn:oasis:names:tc:SAML:2.0:status:Success') throw new TypeError('SAML bearer confirmation, conditions, status or audience is invalid.')

  const methods = received.documentElement.getElementsByTagNameNS(DS_NS, 'SignatureMethod'), digests = received.documentElement.getElementsByTagNameNS(DS_NS, 'DigestMethod')
  const assertionMethods = assertion.getElementsByTagNameNS(DS_NS, 'SignatureMethod'), assertionDigests = assertion.getElementsByTagNameNS(DS_NS, 'DigestMethod')
  if (methods.length !== 2 || digests.length !== 2 || assertionMethods.length !== 1 || assertionDigests.length !== 1 || Array.from(methods).some(node => node.getAttribute('Algorithm') !== 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256') || Array.from(digests).some(node => node.getAttribute('Algorithm') !== 'http://www.w3.org/2001/04/xmlenc#sha256') || assertionMethods[0]!.getAttribute('Algorithm') !== 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256' || assertionDigests[0]!.getAttribute('Algorithm') !== 'http://www.w3.org/2001/04/xmlenc#sha256') throw new TypeError('SAML requires RSA-SHA256 signatures and SHA256 digests.')
  // Extract identity fields directly from the signature-verified `assertion` DOM
  // rather than trusting unverified fields parsed out of `node-saml`'s `profile`.
  const issuerNodes = Array.from(assertion.childNodes).filter(node => node.nodeType === 1 && (node as typeof root).namespaceURI === SAML_NS && (node as typeof root).localName === 'Issuer') as (typeof root)[]
  const verifiedIssuer = issuerNodes.length === 1 ? (issuerNodes[0]!.textContent ?? '').trim() : ''
  const nameIdNodes = assertion.getElementsByTagNameNS(SAML_NS, 'NameID')
  const verifiedNameId = nameIdNodes.length === 1 ? (nameIdNodes[0]!.textContent ?? '').trim() : ''
  const verifiedNameIdFormat = nameIdNodes.length === 1 ? (nameIdNodes[0]!.getAttribute('Format') ?? '') : ''
  if (verifiedIssuer !== config.issuer || verifiedNameIdFormat !== PERSISTENT || !verifiedNameId)
    throw new TypeError('Verified SAML assertion issuer or persistent NameID is invalid.')

  let email: string | null = null
  const EMAIL_ATTR_NAMES = new Set([
    'email',
    'mail',
    'emailaddress',
    'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress',
    'urn:oid:0.9.2342.19200300.100.1.3',
  ])
  const attributes = assertion.getElementsByTagNameNS(SAML_NS, 'Attribute')

  for (let i = 0; i < attributes.length; i++) {
    const attr = attributes[i]!
    const name = (attr.getAttribute('Name') ?? '').trim().toLowerCase()
    const friendly = (attr.getAttribute('FriendlyName') ?? '').trim().toLowerCase()
    if (!EMAIL_ATTR_NAMES.has(name) && !EMAIL_ATTR_NAMES.has(friendly))
      continue

    const values = attr.getElementsByTagNameNS(SAML_NS, 'AttributeValue')
    const raw = values.length > 0 ? (values[0]!.textContent ?? '').trim() : ''

    if (raw) {
      email = raw
      break
    }
  }

  return {
    issuer: verifiedIssuer,
    subject: verifiedNameId,
    email,
    emailVerified: Boolean(config.trustedEmailVerification && email !== null),
  }
}

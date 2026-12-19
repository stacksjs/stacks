import { createHash, sign, verify } from 'node:crypto'

export interface SlsaProvenanceInput {
  artifactName: string
  artifactContent: string | Uint8Array
  builderId: string
  sourceUri: string
  gitCommitSha: string
  buildType?: string
  nowMs?: number
}

export interface SlsaAttestationEnvelope {
  payloadType: 'application/vnd.in-toto+json'
  payloadBase64: string
  signatureBase64: string
  subjectSha256: string
}

const EXPECTED_PAYLOAD_TYPE = 'application/vnd.in-toto+json'
const MAX_STATEMENT_BYTES = 512 * 1024

function buildDssePae(payloadType: string, payloadBytes: Buffer): Buffer {
  const prefix = Buffer.from(
    `DSSEv1 ${Buffer.byteLength(payloadType, 'utf8')} ${payloadType} ${payloadBytes.length} `,
    'utf8',
  )
  return Buffer.concat([prefix, payloadBytes])
}

export function createSlsaAttestation(input: SlsaProvenanceInput, privateKeyPem: string): SlsaAttestationEnvelope {
  const subjectSha256 = createHash('sha256').update(input.artifactContent).digest('hex')
  const statement = {
    _type: 'https://in-toto.io/Statement/v1',
    subject: [{ name: input.artifactName, digest: { sha256: subjectSha256 } }],
    predicateType: 'https://slsa.dev/provenance/v1',
    predicate: {
      buildDefinition: {
        buildType: input.buildType ?? 'https://stacksjs.org/builds/v1',
        externalParameters: {
          sourceUri: input.sourceUri,
          gitCommitSha: input.gitCommitSha,
        },
      },
      runDetails: {
        builder: { id: input.builderId },
        metadata: { finishedOn: new Date(input.nowMs ?? Date.now()).toISOString() },
      },
    },
  }

  const payloadBytes = Buffer.from(JSON.stringify(statement), 'utf8')
  const payloadBase64 = payloadBytes.toString('base64')
  const pae = buildDssePae(EXPECTED_PAYLOAD_TYPE, payloadBytes)
  const sig = sign(null, pae, privateKeyPem)
  return {
    payloadType: EXPECTED_PAYLOAD_TYPE,
    payloadBase64,
    signatureBase64: sig.toString('base64'),
    subjectSha256,
  }
}

export function verifySlsaAttestation(
  envelope: SlsaAttestationEnvelope,
  publicKeyPem: string,
  expectedArtifactContent?: string | Uint8Array,
): { valid: boolean, subjectSha256?: string, builderId?: string, gitCommitSha?: string, reason?: string } {
  if (
    !envelope
    || typeof envelope !== 'object'
    || envelope.payloadType !== EXPECTED_PAYLOAD_TYPE
    || typeof envelope.payloadBase64 !== 'string'
    || typeof envelope.signatureBase64 !== 'string'
  ) {
    return { valid: false, reason: 'invalid_envelope_structure' }
  }

  const payloadBytes = Buffer.from(envelope.payloadBase64, 'base64')
  if (payloadBytes.length === 0 || payloadBytes.length > MAX_STATEMENT_BYTES) {
    return { valid: false, reason: 'payload_size_out_of_bounds' }
  }
  const sigBytes = Buffer.from(envelope.signatureBase64, 'base64')
  if (sigBytes.length !== 64) {
    return { valid: false, reason: 'invalid_signature_length' }
  }

  const pae = buildDssePae(envelope.payloadType, payloadBytes)
  let sigOk = false
  try {
    sigOk = verify(null, pae, publicKeyPem, sigBytes)
  }
  catch {
    sigOk = false
  }
  if (!sigOk) return { valid: false, reason: 'invalid_dsse_signature' }

  let parsed: {
    subject?: Array<{ digest?: { sha256?: string } }>
    predicate?: {
      buildDefinition?: { externalParameters?: { gitCommitSha?: string } }
      runDetails?: { builder?: { id?: string } }
    }
  }
  try {
    parsed = JSON.parse(payloadBytes.toString('utf8'))
  }
  catch {
    return { valid: false, reason: 'malformed_statement' }
  }

  const stmtSha = parsed.subject?.[0]?.digest?.sha256
  if (!stmtSha) return { valid: false, reason: 'missing_subject_digest' }

  if (expectedArtifactContent !== undefined) {
    const actualSha = createHash('sha256').update(expectedArtifactContent).digest('hex')
    if (actualSha !== stmtSha) {
      return { valid: false, subjectSha256: stmtSha, reason: 'artifact_digest_mismatch' }
    }
  }

  return {
    valid: true,
    subjectSha256: stmtSha,
    builderId: parsed.predicate?.runDetails?.builder?.id,
    gitCommitSha: parsed.predicate?.buildDefinition?.externalParameters?.gitCommitSha,
  }
}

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

  const payloadBase64 = Buffer.from(JSON.stringify(statement), 'utf8').toString('base64')
  const pae = `DSSEv1 28 application/vnd.in-toto+json ${Buffer.byteLength(payloadBase64)} ${payloadBase64}`
  const sig = sign(null, Buffer.from(pae, 'utf8'), privateKeyPem)
  return {
    payloadType: 'application/vnd.in-toto+json',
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
  const pae = `DSSEv1 28 ${envelope.payloadType} ${Buffer.byteLength(envelope.payloadBase64)} ${envelope.payloadBase64}`
  let sigOk = false
  try {
    sigOk = verify(null, Buffer.from(pae, 'utf8'), publicKeyPem, Buffer.from(envelope.signatureBase64, 'base64'))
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
    parsed = JSON.parse(Buffer.from(envelope.payloadBase64, 'base64').toString('utf8'))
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

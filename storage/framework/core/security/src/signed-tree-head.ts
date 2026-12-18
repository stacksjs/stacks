import { sign, verify } from 'node:crypto'

export interface SignedTreeHead {
  logId: string
  treeSize: number
  rootHashHex: string
  timestampIso: string
  signatureBase64: string
}

function sthSigningPayload(sth: Omit<SignedTreeHead, 'signatureBase64'>): string {
  return `STH-V1|${sth.logId}|${sth.treeSize}|${sth.rootHashHex.toLowerCase()}|${sth.timestampIso}`
}

export function createSignedTreeHead(
  input: { logId: string, treeSize: number, rootHashHex: string, nowMs?: number },
  privateKeyPem: string,
): SignedTreeHead {
  const base: Omit<SignedTreeHead, 'signatureBase64'> = {
    logId: input.logId.trim(),
    treeSize: Math.max(0, Math.floor(input.treeSize)),
    rootHashHex: input.rootHashHex.trim().toLowerCase(),
    timestampIso: new Date(input.nowMs ?? Date.now()).toISOString(),
  }
  const sig = sign(null, Buffer.from(sthSigningPayload(base), 'utf8'), privateKeyPem).toString('base64')
  return { ...base, signatureBase64: sig }
}

export function verifySignedTreeHead(sth: SignedTreeHead, publicKeyPem: string): boolean {
  const { signatureBase64, ...base } = sth
  try {
    return verify(null, Buffer.from(sthSigningPayload(base), 'utf8'), publicKeyPem, Buffer.from(signatureBase64, 'base64'))
  }
  catch {
    return false
  }
}

export function verifyTreeHeadExtension(
  older: SignedTreeHead,
  newer: SignedTreeHead,
  publicKeyPem: string,
): { consistent: boolean, reason?: string } {
  if (!verifySignedTreeHead(older, publicKeyPem) || !verifySignedTreeHead(newer, publicKeyPem)) {
    return { consistent: false, reason: 'invalid_sth_signature' }
  }
  if (older.logId !== newer.logId) {
    return { consistent: false, reason: 'log_id_mismatch' }
  }
  if (newer.treeSize < older.treeSize) {
    return { consistent: false, reason: 'tree_size_regressed' }
  }
  if (newer.treeSize === older.treeSize && newer.rootHashHex !== older.rootHashHex) {
    return { consistent: false, reason: 'split_view_equivocation' }
  }
  if (Date.parse(newer.timestampIso) < Date.parse(older.timestampIso)) {
    return { consistent: false, reason: 'timestamp_regressed' }
  }
  return { consistent: true }
}

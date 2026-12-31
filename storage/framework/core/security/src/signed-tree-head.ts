import { Buffer } from 'node:buffer'
import { sign, verify } from 'node:crypto'

export interface SignedTreeHead {
  logId: string
  treeSize: number
  rootHashHex: string
  timestampIso: string
  signatureBase64: string
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i

function sthSigningPayload(sth: Omit<SignedTreeHead, 'signatureBase64'>): string {
  return JSON.stringify(['STH-V1', sth.logId, sth.treeSize, sth.rootHashHex.toLowerCase(), sth.timestampIso])
}

export function createSignedTreeHead(
  input: { logId: string, treeSize: number, rootHashHex: string, nowMs?: number },
  privateKeyPem: string,
): SignedTreeHead {
  const logId = typeof input.logId === 'string' ? input.logId.trim() : ''
  if (!logId) {
    throw new RangeError('SignedTreeHead logId must be a non-empty string')
  }

  if (!Number.isFinite(input.treeSize) || input.treeSize < 0) {
    throw new RangeError('SignedTreeHead treeSize must be a finite non-negative number')
  }

  const rootHashHex = typeof input.rootHashHex === 'string' ? input.rootHashHex.trim().toLowerCase() : ''
  if (!SHA256_HEX_RE.test(rootHashHex)) {
    throw new RangeError('SignedTreeHead rootHashHex must be a 64-character SHA-256 hex digest')
  }

  const nowMs = input.nowMs ?? Date.now()
  if (!Number.isFinite(nowMs)) {
    throw new RangeError('SignedTreeHead nowMs must be a finite epoch millisecond value')
  }

  const base: Omit<SignedTreeHead, 'signatureBase64'> = {
    logId,
    treeSize: Math.floor(input.treeSize),
    rootHashHex,
    timestampIso: new Date(nowMs).toISOString(),
  }
  const sig = sign(null, Buffer.from(sthSigningPayload(base), 'utf8'), privateKeyPem).toString('base64')
  return { ...base, signatureBase64: sig }
}

export function verifySignedTreeHead(sth: SignedTreeHead, publicKeyPem: string): boolean {
  if (
    !sth
    || typeof sth !== 'object'
    || typeof sth.logId !== 'string'
    || sth.logId.trim().length === 0
    || !Number.isInteger(sth.treeSize)
    || sth.treeSize < 0
    || typeof sth.rootHashHex !== 'string'
    || !SHA256_HEX_RE.test(sth.rootHashHex)
    || typeof sth.timestampIso !== 'string'
    || !Number.isFinite(Date.parse(sth.timestampIso))
    || typeof sth.signatureBase64 !== 'string'
  ) {
    return false
  }

  const { signatureBase64, ...base } = sth

  try {
    const sigBuf = Buffer.from(signatureBase64, 'base64')
    if (sigBuf.length !== 64 || sigBuf.toString('base64') !== signatureBase64) return false

    return verify(null, Buffer.from(sthSigningPayload(base), 'utf8'), publicKeyPem, sigBuf)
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
  if (newer.treeSize === older.treeSize && newer.rootHashHex.toLowerCase() !== older.rootHashHex.toLowerCase()) {
    return { consistent: false, reason: 'split_view_equivocation' }
  }
  const olderTs = Date.parse(older.timestampIso)
  const newerTs = Date.parse(newer.timestampIso)
  if (!Number.isFinite(olderTs) || !Number.isFinite(newerTs)) {
    return { consistent: false, reason: 'invalid_timestamp' }
  }
  if (newerTs < olderTs) {
    return { consistent: false, reason: 'timestamp_regressed' }
  }
  return { consistent: true }
}

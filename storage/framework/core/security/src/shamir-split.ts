import { randomBytes } from 'node:crypto'

export interface ShamirShare {
  id: number // 1..255
  threshold: number
  dataHex: string
}

/** Multiply two elements in GF(2^8) with AES irreducible polynomial 0x11b. */
function gfMul(a: number, b: number): number {
  let p = 0
  let x = a & 0xff
  let y = b & 0xff

  for (let i = 0; i < 8; i++) {
    if ((y & 1) !== 0) p ^= x
    const hi = (x & 0x80) !== 0
    x = (x << 1) & 0xff
    if (hi) x ^= 0x1b
    y >>= 1
  }

  return p
}

function gfPow(base: number, exp: number): number {
  let result = 1
  let b = base & 0xff
  let e = exp

  while (e > 0) {
    if ((e & 1) !== 0) result = gfMul(result, b)
    b = gfMul(b, b)
    e >>= 1
  }

  return result
}

function gfInv(a: number): number {
  if (a === 0) throw new Error('Division by zero in GF(256)')

  return gfPow(a, 254)
}

function gfDiv(a: number, b: number): number {
  return gfMul(a, gfInv(b))
}

function evalPoly(coeffs: Uint8Array, x: number): number {
  let y = 0

  for (let i = coeffs.length - 1; i >= 0; i--) {
    y = gfMul(y, x) ^ coeffs[i]!
  }

  return y
}

/**
 * Splits a secret buffer/string into `totalShares` Shamir shares over GF(256)
 * where any `threshold` shares reconstruct the exact secret and fewer reveal zero bits.
 */
export function splitSecret(
  secret: string | Uint8Array,
  totalShares: number,
  threshold: number,
  maxSecretBytes = 65_536,
): ShamirShare[] {
  if (!Number.isInteger(totalShares) || !Number.isInteger(threshold) || threshold < 2 || totalShares < threshold || totalShares > 255) {
    throw new RangeError('Shamir split requires 2 <= threshold <= totalShares <= 255')
  }

  const secretBytes = typeof secret === 'string' ? Buffer.from(secret, 'utf8') : Buffer.from(secret)
  if (secretBytes.length === 0) {
    throw new RangeError('Secret must not be empty')
  }

  if (secretBytes.length > maxSecretBytes) {
    throw new RangeError(`Secret exceeds maximum allowed length of ${maxSecretBytes} bytes`)
  }

  const buffers = Array.from({ length: totalShares }, () => Buffer.alloc(secretBytes.length))
  const coeffs = new Uint8Array(threshold)

  try {
    for (let byteIdx = 0; byteIdx < secretBytes.length; byteIdx++) {
      coeffs[0] = secretBytes[byteIdx]!
      const rand = randomBytes(threshold - 1)

      for (let c = 1; c < threshold; c++) {
        coeffs[c] = rand[c - 1]!
      }

      for (let shareIdx = 0; shareIdx < totalShares; shareIdx++) {
        buffers[shareIdx]![byteIdx] = evalPoly(coeffs, shareIdx + 1)
      }
    }

    return buffers.map((buf, idx) => ({
      id: idx + 1,
      threshold,
      dataHex: buf.toString('hex'),
    }))
  }
  finally {
    coeffs.fill(0)
    secretBytes.fill(0)
    for (const buf of buffers) buf.fill(0)
  }
}

/**
 * Reconstructs the original secret from at least `threshold` distinct Shamir shares
 * via Lagrange interpolation at x = 0 over GF(256).
 */
export function combineShares(shares: readonly ShamirShare[], maxSecretBytes: number = 64 * 1024): Buffer {
  if (shares.length < 2) {
    throw new Error('At least 2 shares are required to reconstruct a secret')
  }

  if (shares.length > 255) {
    throw new RangeError('At most 255 Shamir shares are supported')
  }

  const requiredThreshold = Math.max(2, ...shares.map(s => (Number.isInteger(s.threshold) ? s.threshold : 2)))
  if (shares.length < requiredThreshold) {
    throw new Error(`At least ${requiredThreshold} shares are required to satisfy threshold`)
  }

  const seen = new Set<number>()
  const decoded = shares.map((s) => {
    if (!Number.isInteger(s.id) || s.id < 1 || s.id > 255 || seen.has(s.id)) {
      throw new Error(`Invalid or duplicate share id: ${s.id}`)
    }

    const cleanHex = String(s.dataHex ?? '').trim()
    if (cleanHex.length === 0 || cleanHex.length % 2 !== 0 || !/^[a-f0-9]+$/i.test(cleanHex)) {
      throw new Error(`Invalid hex payload for share id ${s.id}`)
    }

    if (cleanHex.length / 2 > maxSecretBytes) {
      throw new RangeError(`Share payload exceeds maximum allowed length of ${maxSecretBytes} bytes`)
    }

    seen.add(s.id)
    return { id: s.id, bytes: Buffer.from(cleanHex, 'hex') }
  })

  try {
    const len = decoded[0]!.bytes.length
    if (len === 0 || decoded.some(d => d.bytes.length !== len)) {
      throw new Error('All Shamir shares must have equal non-empty byte length')
    }

    const out = Buffer.alloc(len)

    for (let byteIdx = 0; byteIdx < len; byteIdx++) {
      let acc = 0

      for (let i = 0; i < decoded.length; i++) {
        const xi = decoded[i]!.id
        const yi = decoded[i]!.bytes[byteIdx]!
        let basis = 1

        for (let j = 0; j < decoded.length; j++) {
          if (i === j) continue

          const xj = decoded[j]!.id
          // Lagrange basis at x=0: prod(xj / (xj ^ xi))
          basis = gfMul(basis, gfDiv(xj, xj ^ xi))
        }

        acc ^= gfMul(yi, basis)
      }

      out[byteIdx] = acc
    }

    return out
  }
  finally {
    for (const d of decoded) d.bytes.fill(0)
  }
}

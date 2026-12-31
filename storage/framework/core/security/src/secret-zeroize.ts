/**
 * Explicitly zeroes mutable byte buffers holding cryptographic keys, PINs, or
 * derived secrets immediately after use to reduce residual heap exposure.
 */
export function zeroizeBuffer(buf: Uint8Array | Buffer): void {
  buf.fill(0)
}

export async function withEphemeralSecret<T>(
  secretBytes: Uint8Array | Buffer,
  work: (secret: Uint8Array | Buffer) => Promise<T> | T,
): Promise<T> {
  const copy = Buffer.from(secretBytes)

  try {
    return await work(copy)
  }
  finally {
    copy.fill(0)
  }
}

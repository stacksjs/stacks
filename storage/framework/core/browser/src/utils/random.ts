const POOL_SIZE_MULTIPLIER = 128
const MAX_CRYPTO_CHUNK = 65536
let pool: Uint8Array | null = null
let poolOffset = 0

const urlAlphabet = 'useandom-26T198340PX75pxJACKVERYMINDBUSHWOLF_GQZbfghjklqvwyzrict'

function fillRandomBytes(buffer: Uint8Array): void {
  for (let offset = 0; offset < buffer.length; offset += MAX_CRYPTO_CHUNK) {
    const end = Math.min(offset + MAX_CRYPTO_CHUNK, buffer.length)
    globalThis.crypto.getRandomValues(buffer.subarray(offset, end))
  }
}

function fillPool(bytes: number) {
  if (!pool || pool.length < bytes) {
    pool = new Uint8Array(Math.max(bytes, Math.min(MAX_CRYPTO_CHUNK, bytes * POOL_SIZE_MULTIPLIER)))
    fillRandomBytes(pool)
    poolOffset = 0
  }
  else if (poolOffset + bytes > pool.length) {
    fillRandomBytes(pool)
    poolOffset = 0
  }

  poolOffset += bytes
}

function randomPool(bytes: number): Uint8Array {
  const count = Number.isFinite(bytes) ? Math.max(0, Math.floor(bytes)) : 0
  if (count === 0)
    return new Uint8Array(0)

  fillPool(count)

  if (!pool) {
    throw new Error('Pool is not initialized')
  }

  return pool.subarray(poolOffset - count, poolOffset)
}

function customRandom(alphabet: string, defaultSize: number, getRandom: (bytes: number) => Uint8Array) {
  if (!alphabet.length)
    throw new RangeError('Alphabet must not be empty')

  const mask = (2 << (31 - Math.clz32((alphabet.length - 1) | 1))) - 1
  const safeDefault = Number.isFinite(defaultSize) ? Math.max(0, Math.floor(defaultSize)) : 21
  const step = Math.max(1, Math.ceil((1.6 * mask * Math.max(1, safeDefault)) / alphabet.length))

  return (size: number = safeDefault): string => {
    const target = Number.isFinite(size) ? Math.floor(size) : 0
    if (target <= 0)
      return ''

    let id = ''

    while (true) {
      const bytes = getRandom(step)
      let i = bytes.length

      while (i--) {
        const byte = bytes[i]
        if (byte === undefined) continue

        id += alphabet[byte & mask] || ''
        if (id.length >= target)
          return id
      }
    }
  }
}

function customAlphabet(alphabet: string, size: number = 21): (size?: number) => string {
  return customRandom(alphabet, size, randomPool)
}

function randomNonSecure(size = 21): string {
  // Always prefer CSPRNG (pooled crypto.getRandomValues) when available so
  // callers cannot accidentally mint predictable IDs via Math.random().
  if (typeof globalThis.crypto?.getRandomValues === 'function')
    return random(size)

  const count = Number.isFinite(size) ? Math.floor(size) : 0
  if (count <= 0)
    return ''

  let id = ''
  let i = count

  while (i--) {
    id += urlAlphabet[(Math.random() * 64) | 0]
  }

  return id
}

function random(size: number = 21): string {
  const count = Number.isFinite(size) ? Math.floor(size) : 0
  if (count <= 0)
    return ''

  fillPool(count)

  if (!pool) {
    return ''
  }

  let id = ''

  // We are reading directly from the random pool to avoid creating new array
  for (let i = poolOffset - count; i < poolOffset; i++) {
    const byte = pool[i]
    if (byte === undefined) continue

    id += urlAlphabet[byte & 63]
  }

  return id
}

export {
  customAlphabet,
  customRandom,
  random,
  randomNonSecure,
}

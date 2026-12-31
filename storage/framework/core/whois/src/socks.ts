/**
 * Native SOCKS client implementation using Node/Bun TCP APIs
 * Replaces the 'socks' npm package
 */

import Net from 'node:net'

export enum SocksVersion {
  SOCKS4 = 4,
  SOCKS5 = 5,
}

export type SocksProxyType = 4 | 5

export type SocksCommand = 'connect' | 'bind' | 'associate'

export type SocksConnectCallback = (err: Error | null, info?: SocksClientEstablishedEvent) => void

export interface SocksProxy {
  host: string
  port: number
  type: SocksProxyType
  userId?: string
  password?: string
}

export interface SocksDestination {
  host: string
  port: number
}

export interface SocksClientOptions {
  proxy: SocksProxy
  command: SocksCommand
  destination: SocksDestination
  timeout?: number
}

export interface SocksClientEstablishedEvent {
  socket: Net.Socket
  remoteHost?: string
  remotePort?: number
}

const DEFAULT_SOCKS_TIMEOUT_MS = 15_000

/**
 * Expand an IPv6 address (including compressed `::` and embedded IPv4 forms)
 * into a 16-byte big-endian Buffer.
 */
export function encodeIPv6(rawAddress: string): Buffer {
  const stripped = rawAddress.trim().replace(/^\[|\]$/g, '').split('%')[0]
  if (!stripped)
    throw new Error(`Invalid IPv6 address: ${rawAddress}`)

  const doubleColonParts = stripped.split('::')
  if (doubleColonParts.length > 2)
    throw new Error(`Invalid IPv6 address: ${rawAddress}`)

  const parseGroups = (part: string): number[] => {
    if (!part)
      return []

    const tokens = part.split(':')
    const groups: number[] = []

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!

      if (i === tokens.length - 1 && token.includes('.')) {
        const octets = token.split('.')
        if (octets.length !== 4)
          throw new Error(`Invalid embedded IPv4 in IPv6 address: ${rawAddress}`)

        const nums = octets.map((o) => {
          if (!/^\d{1,3}$/.test(o))
            throw new Error(`Invalid embedded IPv4 in IPv6 address: ${rawAddress}`)

          const n = Number(o)
          if (n < 0 || n > 255)
            throw new Error(`Invalid embedded IPv4 in IPv6 address: ${rawAddress}`)

          return n
        })

        groups.push((nums[0]! << 8) | nums[1]!, (nums[2]! << 8) | nums[3]!)
      }
      else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token))
          throw new Error(`Invalid IPv6 group "${token}" in address: ${rawAddress}`)

        groups.push(Number.parseInt(token, 16))
      }
    }

    return groups
  }

  let groups: number[]

  if (doubleColonParts.length === 1) {
    groups = parseGroups(doubleColonParts[0]!)
    if (groups.length !== 8)
      throw new Error(`Invalid IPv6 address (expected 8 groups): ${rawAddress}`)
  }
  else {
    const left = parseGroups(doubleColonParts[0]!)
    const right = parseGroups(doubleColonParts[1]!)
    const missing = 8 - (left.length + right.length)
    if (missing < 1)
      throw new Error(`Invalid IPv6 address (too many groups): ${rawAddress}`)

    groups = [...left, ...Array.from<number>({ length: missing }).fill(0), ...right]
  }

  const buf = Buffer.alloc(16)
  for (let i = 0; i < 8; i++)
    buf.writeUInt16BE(groups[i]!, i * 2)
  return buf
}

/**
 * Native SOCKS client implementation
 */
export class SocksClient {
  private options: SocksClientOptions

  constructor(options: SocksClientOptions) {
    this.options = options
  }

  /**
   * Create a SOCKS connection
   *
   * @param options SOCKS connection options
   * @param callback Callback with error or connection info
   */
  static createConnection(
    options: SocksClientOptions,
    callback: (err: Error | null, info?: SocksClientEstablishedEvent) => void,
  ): void {
    const client = new SocksClient(options)
    client.connect(callback)
  }

  /**
   * Establish SOCKS connection with multi-chunk read support and clean socket cleanup.
   */
  private connect(callback: (err: Error | null, info?: SocksClientEstablishedEvent) => void): void {
    const socket = new Net.Socket()
    const { proxy } = this.options
    const timeoutMs = this.options.timeout ?? DEFAULT_SOCKS_TIMEOUT_MS

    let settled = false
    let buffered: Buffer = Buffer.alloc(0)
    let pendingRead: {
      minBytes: number
      resolve: (chunk: Buffer) => void
      reject: (err: Error) => void
    } | null = null

    const cleanupListeners = (): void => {
      socket.removeListener('data', onData)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
      socket.removeListener('end', onEnd)
      socket.removeListener('timeout', onTimeout)
      socket.setTimeout(0)
    }

    const fail = (err: Error): void => {
      if (settled)
        return

      settled = true
      cleanupListeners()
      const reader = pendingRead
      pendingRead = null
      socket.destroy()
      if (reader)
        reader.reject(err)
      callback(err)
    }

    const succeed = (): void => {
      if (settled)
        return

      settled = true
      cleanupListeners()

      if (buffered.length > 0) {
        const trailing = buffered
        buffered = Buffer.alloc(0)
        socket.unshift(trailing)
      }

      callback(null, { socket })
    }

    const flushPendingRead = (): void => {
      if (!pendingRead)
        return

      if (buffered.length >= pendingRead.minBytes) {
        const { minBytes, resolve } = pendingRead
        pendingRead = null
        const slice = buffered.subarray(0, minBytes)
        buffered = buffered.subarray(minBytes)
        resolve(slice)
      }
    }

    const readExact = (byteCount: number): Promise<Buffer> => {
      if (settled)
        return Promise.reject(new Error('SOCKS connection already closed'))

      if (buffered.length >= byteCount) {
        const slice = buffered.subarray(0, byteCount)
        buffered = buffered.subarray(byteCount)
        return Promise.resolve(slice)
      }

      return new Promise<Buffer>((resolve, reject) => {
        pendingRead = { minBytes: byteCount, resolve, reject }
      })
    }

    const MAX_HANDSHAKE_BYTES = 16 * 1024
    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk

      if (buffered.length + buf.length > MAX_HANDSHAKE_BYTES) {
        fail(new Error(`SOCKS proxy handshake exceeded maximum buffer (${MAX_HANDSHAKE_BYTES} bytes)`))
        return
      }

      buffered = buffered.length === 0 ? Buffer.from(buf) : Buffer.concat([buffered, buf])
      flushPendingRead()
    }

    const onError = (err: Error): void => {
      fail(err)
    }

    const onTimeout = (): void => {
      fail(new Error(`SOCKS handshake timed out after ${timeoutMs}ms`))
    }

    const onEnd = (): void => {
      if (!settled)
        fail(new Error('SOCKS proxy closed connection before handshake completed'))
    }

    const onClose = (): void => {
      if (!settled)
        fail(new Error('SOCKS proxy socket closed before handshake completed'))
    }

    socket.setTimeout(timeoutMs)
    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('timeout', onTimeout)
    socket.on('end', onEnd)
    socket.on('close', onClose)

    socket.connect({ port: proxy.port, host: proxy.host }, () => {
      const handshake = proxy.type === 5
        ? this.handshakeSocks5(socket, readExact)
        : this.handshakeSocks4(socket, readExact)

      handshake.then(
        () => succeed(),
        (err: unknown) => fail(err instanceof Error ? err : new Error(String(err))),
      )
    })
  }

  /**
   * SOCKS4/4a handshake
   */
  private async handshakeSocks4(
    socket: Net.Socket,
    readExact: (byteCount: number) => Promise<Buffer>,
  ): Promise<void> {
    const { destination, proxy } = this.options
    const port = destination.port
    const userId = proxy.userId || ''

    if (userId.includes('\0') || destination.host.includes('\0'))
      throw new Error('SOCKS4 userId and destination host must not contain null bytes')

    const isV4 = this.isIPv4(destination.host)
    const ipBuffer = isV4
      ? Buffer.from(destination.host.split('.').map(Number))
      : Buffer.from([0, 0, 0, 1]) // SOCKS4a marker

    const baseRequest = Buffer.concat([
      Buffer.from([0x04, 0x01, (port >> 8) & 0xFF, port & 0xFF]),
      ipBuffer,
      Buffer.from(userId),
      Buffer.from([0x00]),
    ])

    const payload = isV4
      ? baseRequest
      : Buffer.concat([baseRequest, Buffer.from(destination.host), Buffer.from([0x00])])

    socket.write(payload)

    const response = await readExact(8)
    const status = response[1]
    if (status !== 0x5A)
      throw new Error(`SOCKS4 connection failed with status: ${status}`)
  }

  /**
   * SOCKS5 handshake (method negotiation, optional RFC 1929 auth, CONNECT)
   */
  private async handshakeSocks5(
    socket: Net.Socket,
    readExact: (byteCount: number) => Promise<Buffer>,
  ): Promise<void> {
    const { destination, proxy } = this.options

    // Step 1: Greeting
    const authMethods = proxy.userId && proxy.password ? [0x00, 0x02] : [0x00]
    socket.write(Buffer.from([0x05, authMethods.length, ...authMethods]))

    const greetingReply = await readExact(2)
    if (greetingReply[0] !== 0x05)
      throw new Error('Invalid SOCKS5 greeting response')

    const selectedMethod = greetingReply[1]
    if (selectedMethod === 0xFF)
      throw new Error('No acceptable authentication methods')

    // Step 2: Optional username/password authentication
    if (selectedMethod === 0x02) {
      const usernameBuf = Buffer.from(proxy.userId || '', 'utf8')
      const passwordBuf = Buffer.from(proxy.password || '', 'utf8')
      if (usernameBuf.length > 255 || passwordBuf.length > 255)
        throw new Error('SOCKS5 credentials exceed maximum length of 255 bytes')

      const authRequest = Buffer.concat([
        Buffer.from([0x01, usernameBuf.length]),
        usernameBuf,
        Buffer.from([passwordBuf.length]),
        passwordBuf,
      ])
      socket.write(authRequest)

      const authReply = await readExact(2)
      if (authReply[0] !== 0x01)
        throw new Error('Invalid SOCKS5 auth response')
      if (authReply[1] !== 0x00)
        throw new Error('SOCKS5 authentication failed')
    }
    else if (selectedMethod !== 0x00) {
      throw new Error(`Unsupported SOCKS5 authentication method: ${selectedMethod}`)
    }

    // Step 3: CONNECT request
    const port = destination.port
    let addressType: number
    let addressBuffer: Buffer

    if (this.isIPv4(destination.host)) {
      addressType = 0x01
      addressBuffer = Buffer.from(destination.host.split('.').map(Number))
    }
    else if (this.isIPv6(destination.host)) {
      addressType = 0x04
      addressBuffer = encodeIPv6(destination.host)
    }
    else {
      addressType = 0x03
      const hostBuf = Buffer.from(destination.host, 'utf8')
      if (hostBuf.length > 255)
        throw new Error('SOCKS5 destination hostname exceeds 255 bytes')

      addressBuffer = Buffer.concat([Buffer.from([hostBuf.length]), hostBuf])
    }

    const request = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, addressType]),
      addressBuffer,
      Buffer.from([(port >> 8) & 0xFF, port & 0xFF]),
    ])
    socket.write(request)

    // Read variable-length SOCKS5 connect reply across arbitrary TCP chunks
    const header = await readExact(4)
    if (header[0] !== 0x05)
      throw new Error('Invalid SOCKS5 connect response')

    const status = header[1]
    const atyp = header[3]

    // Drain BND.ADDR + BND.PORT according to ATYP
    if (atyp === 0x01) {
      await readExact(4 + 2)
    }
    else if (atyp === 0x04) {
      await readExact(16 + 2)
    }
    else if (atyp === 0x03) {
      const lenBuf = await readExact(1)
      await readExact(lenBuf[0]! + 2)
    }
    else {
      throw new Error(`Invalid SOCKS5 address type in reply: ${atyp}`)
    }

    if (status !== 0x00) {
      const errors: Record<number, string> = {
        0x01: 'General SOCKS server failure',
        0x02: 'Connection not allowed by ruleset',
        0x03: 'Network unreachable',
        0x04: 'Host unreachable',
        0x05: 'Connection refused',
        0x06: 'TTL expired',
        0x07: 'Command not supported',
        0x08: 'Address type not supported',
      }
      const errorMsg = (status !== undefined ? errors[status] : undefined) || `Unknown error (${status})`
      throw new Error(`SOCKS5 connection failed: ${errorMsg}`)
    }
  }

  /**
   * Check if string is a valid IPv4 address
   */
  private isIPv4(address: string): boolean {
    const ipv4Regex = /^(?:\d{1,3}\.){3}\d{1,3}$/
    if (!ipv4Regex.test(address))
      return false

    const parts = address.split('.').map(Number)
    return parts.every(part => part >= 0 && part <= 255)
  }

  /**
   * Check if string is an IPv6 address literal
   */
  private isIPv6(address: string): boolean {
    const stripped = address.trim().replace(/^\[|\]$/g, '')
    return stripped.includes(':')
  }
}

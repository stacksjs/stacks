import Net from 'node:net'
import { describe, expect, it } from 'bun:test'
import { encodeIPv6, SocksClient } from '../src/socks'

describe('SocksClient', () => {
  it('should create SocksClient instance', () => {
    const client = new SocksClient({
      proxy: {
        host: '127.0.0.1',
        port: 1080,
        type: 5,
      },
      command: 'connect',
      destination: {
        host: 'example.com',
        port: 80,
      },
    })

    expect(client).toBeDefined()
  })

  it('should have static createConnection method', () => {
    expect(typeof SocksClient.createConnection).toBe('function')
  })

  // Note: Actual connection tests would require a SOCKS proxy server
  // These tests verify the API is compatible with the socks package
})

describe('SOCKS Types', () => {
  it('should support SOCKS4 proxy type', () => {
    const options = {
      proxy: {
        host: '127.0.0.1',
        port: 1080,
        type: 4 as const,
      },
      command: 'connect' as const,
      destination: {
        host: 'example.com',
        port: 80,
      },
    }

    expect(options.proxy.type).toBe(4)
  })

  it('should support SOCKS5 proxy type', () => {
    const options = {
      proxy: {
        host: '127.0.0.1',
        port: 1080,
        type: 5 as const,
        userId: 'user',
        password: 'pass',
      },
      command: 'connect' as const,
      destination: {
        host: 'example.com',
        port: 80,
      },
    }

    expect(options.proxy.type).toBe(5)
    expect(options.proxy.userId).toBe('user')
    expect(options.proxy.password).toBe('pass')
  })
})

describe('SOCKS5 IPv6 encoding, multi-chunk TCP reads, and socket cleanup', () => {
  it('encodes compressed and embedded IPv6 addresses into 16 big-endian bytes', () => {
    expect(encodeIPv6('::1').toString('hex')).toBe('00000000000000000000000000000001')
    expect(encodeIPv6('::').toString('hex')).toBe('00000000000000000000000000000000')
    expect(encodeIPv6('2001:db8::1').toString('hex')).toBe('20010db8000000000000000000000001')
    expect(encodeIPv6('[2001:db8::ffff:192.0.2.1]').toString('hex')).toBe('20010db8000000000000ffffc0000201')
    expect(() => encodeIPv6('2001::db8::1')).toThrow('Invalid IPv6')
    expect(() => encodeIPv6('zzzz::1')).toThrow('Invalid IPv6')
  })

  it('completes SOCKS5 handshake with compressed IPv6 destination and fragmented 1-byte TCP replies', async () => {
    let receivedConnect: Buffer = Buffer.alloc(0)
    const proxyServer = Net.createServer((socket) => {
      let stage = 0
      socket.on('data', (chunk) => {
        if (stage === 0) {
          stage = 1
          // Send greeting reply 1 byte at a time
          socket.write(Buffer.from([0x05]))
          setTimeout(() => socket.write(Buffer.from([0x00])), 5)
        }
        else if (stage === 1) {
          receivedConnect = Buffer.concat([receivedConnect, chunk])
          if (receivedConnect.length >= 22) {
            stage = 2
            // Send IPv4 BND reply fragmented across multiple chunks + trailing application payload
            const reply = Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x00, 0x2B])
            const payload = Buffer.from('WHOIS-OK')
            socket.write(reply.subarray(0, 3))
            setTimeout(() => socket.write(reply.subarray(3, 7)), 5)
            setTimeout(() => {
              socket.write(Buffer.concat([reply.subarray(7), payload]))
              socket.end()
            }, 10)
          }
        }
      })
    })

    await new Promise<void>(resolve => proxyServer.listen(0, '127.0.0.1', () => resolve()))
    const { port } = proxyServer.address() as Net.AddressInfo

    try {
      const info = await new Promise<{ socket: Net.Socket }>((resolve, reject) => {
        SocksClient.createConnection({
          proxy: { host: '127.0.0.1', port, type: 5 },
          command: 'connect',
          destination: { host: '2001:db8::1', port: 43 },
        }, (err, established) => {
          if (err || !established)
            reject(err ?? new Error('Missing established event'))
          else
            resolve(established)
        })
      })

      // Verify ATYP=0x04 (IPv6) + 16-byte expanded 2001:db8::1 + port 43 (0x002b)
      expect(receivedConnect[3]).toBe(0x04)
      expect(receivedConnect.subarray(4, 20).toString('hex')).toBe('20010db8000000000000000000000001')
      expect(receivedConnect.readUInt16BE(20)).toBe(43)

      // Verify trailing payload bytes after SOCKS5 reply were preserved
      const trailing = await new Promise<string>((resolve) => {
        const parts: Buffer[] = []
        info.socket.on('data', d => parts.push(Buffer.from(d)))
        info.socket.on('end', () => resolve(Buffer.concat(parts).toString('utf8')))
        info.socket.resume()
      })
      expect(trailing).toBe('WHOIS-OK')
      info.socket.destroy()
    }
    finally {
      proxyServer.close()
    }
  })

  it('destroys socket cleanly on handshake timeout without leaking', async () => {
    const sockets: Net.Socket[] = []
    const silentServer = Net.createServer((socket) => {
      sockets.push(socket)
      // Never respond so the client times out
    })

    await new Promise<void>(resolve => silentServer.listen(0, '127.0.0.1', () => resolve()))
    const { port } = silentServer.address() as Net.AddressInfo

    try {
      await expect(new Promise<void>((resolve, reject) => {
        SocksClient.createConnection({
          proxy: { host: '127.0.0.1', port, type: 5 },
          command: 'connect',
          destination: { host: 'whois.verisign-grs.com', port: 43 },
          timeout: 50,
        }, (err) => {
          if (err)
            reject(err)
          else
            resolve()
        })
      })).rejects.toThrow('timed out')
    }
    finally {
      for (const s of sockets)
        s.destroy()
      silentServer.close()
    }
  })
})

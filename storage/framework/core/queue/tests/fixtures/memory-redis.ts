/**
 * The few Redis commands the batch store uses, over RESP, held in memory. A
 * test can take it `down`: commands then answer with an error, as a server
 * that is still loading its dataset does.
 */
export interface MemoryRedis {
  url: string
  hashes: Map<string, Map<string, string>>
  sets: Map<string, Set<string>>
  down: boolean
  stop: () => void
}

export function startMemoryRedis(): MemoryRedis {
  const hashes = new Map<string, Map<string, string>>()
  const sets = new Map<string, Set<string>>()
  const bulk = (value: string | undefined | null): string => value == null ? '_\r\n' : `$${Buffer.byteLength(value)}\r\n${value}\r\n`
  const int = (value: number): string => `:${value}\r\n`
  const hash = (key: string): Map<string, string> => {
    const found = hashes.get(key) ?? new Map<string, string>()
    hashes.set(key, found)
    return found
  }

  function answer([name = '', key = '', ...args]: string[]): string {
    const command = name.toUpperCase()
    if (command === 'HELLO') return `%1\r\n${bulk('proto')}:3\r\n`
    if (command === 'PING') return '+PONG\r\n'
    if (server.down) return '-LOADING Redis is loading the dataset in memory\r\n'
    switch (command) {
      case 'HSET':
        for (let i = 0; i < args.length; i += 2) hash(key).set(args[i]!, args[i + 1]!)
        return int(args.length / 2)
      case 'HGET': return bulk(hashes.get(key)?.get(args[0]!))
      case 'HGETALL': {
        const entries = [...hashes.get(key) ?? []]
        return `%${entries.length}\r\n${entries.map(([field, value]) => bulk(field) + bulk(value)).join('')}`
      }
      case 'HINCRBY': {
        const next = Number(hash(key).get(args[0]!) ?? 0) + Number(args[1])
        hash(key).set(args[0]!, String(next))
        return int(next)
      }
      case 'HSETNX': {
        if (hash(key).has(args[0]!)) return int(0)
        hash(key).set(args[0]!, args[1]!)
        return int(1)
      }
      case 'DEL': return int(hashes.delete(key) ? 1 : 0)
      case 'SADD': {
        const set = sets.get(key) ?? new Set<string>()
        sets.set(key, set)
        for (const member of args) set.add(member)
        return int(args.length)
      }
      case 'SREM':
        for (const member of args) sets.get(key)?.delete(member)
        return int(args.length)
      case 'SMEMBERS': {
        const members = [...sets.get(key) ?? []]
        return `~${members.length}\r\n${members.map(bulk).join('')}`
      }
      default: return `-ERR unknown command '${command}'\r\n`
    }
  }

  const listener = Bun.listen<{ buffer: Buffer }>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(socket) { socket.data = { buffer: Buffer.alloc(0) } },
      data(socket, chunk) {
        socket.data.buffer = Buffer.concat([socket.data.buffer, chunk])
        for (;;) {
          const parsed = readCommand(socket.data.buffer)
          if (!parsed) return
          socket.data.buffer = socket.data.buffer.subarray(parsed.size)
          socket.write(answer(parsed.parts))
        }
      },
    },
  })
  const server: MemoryRedis = {
    url: `redis://127.0.0.1:${listener.port}`,
    hashes,
    sets,
    down: false,
    stop: () => listener.stop(true),
  }
  return server
}

/** One `*N $len value ...` command from the front of `buffer`, once all of it has arrived. */
function readCommand(buffer: Buffer): { parts: string[], size: number } | null {
  let at = 0
  const line = (): string | null => {
    const end = buffer.indexOf('\r\n', at)
    if (end < 0) return null
    const text = buffer.toString('utf8', at, end)
    at = end + 2
    return text
  }
  const head = line()
  if (!head) return null
  const parts: string[] = []
  for (let i = 0; i < Number(head.slice(1)); i++) {
    const size = line()
    if (size === null) return null
    const length = Number(size.slice(1))
    if (buffer.length < at + length + 2) return null
    parts.push(buffer.toString('utf8', at, at + length))
    at += length + 2
  }
  return { parts, size: at }
}

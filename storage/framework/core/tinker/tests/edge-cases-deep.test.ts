import { describe, expect, it } from 'bun:test'
import {
  createFrameReader,
  encodeFrame,
  FRAME_MARKER,
  hasMagicComments,
  instrumentMagicComments,
  parseStack,
  PROTOCOL_VERSION,
  serialize,
  serializeThrown,
  serveTinker,
  TinkerPreview,
  tokenize,
} from '../src/index'

describe('tinker — wire protocol framing, chunk splitting, corrupt frames & serveTinker edge cases', () => {
  it('encodes/decodes frames across arbitrary chunk splits, preserves stray stdout, and handles corrupt frames', () => {
    const reader = createFrameReader()
    const raw = encodeFrame({ type: 'pong', id: 'p1' })
      + 'stray native log line\n'
      + `${FRAME_MARKER}{not valid json\n`
      + encodeFrame({ type: 'cancelled', id: 'c1' })
      + 'trailing partial without newline'

    // Feed 3 characters at a time to stress chunk boundaries and split markers
    const outputs: Array<{ frame: unknown } | { stray: string }> = []
    for (let i = 0; i < raw.length; i += 3) {
      outputs.push(...reader.push(raw.slice(i, i + 3)))
    }
    outputs.push(...reader.flush())
    // Second flush is empty
    expect(reader.flush()).toEqual([])

    expect(outputs).toEqual([
      { frame: { type: 'pong', id: 'p1' } },
      { stray: 'stray native log line' },
      { stray: `${FRAME_MARKER}{not valid json` },
      { frame: { type: 'cancelled', id: 'c1' } },
      { stray: 'trailing partial without newline' },
    ])
  })

  it('handles malformed JSON, non-object JSON (null/number/array), unknown ops, ping, and exit in serveTinker', async () => {
    const lines = [
      '',
      '   ',
      '{broken json',
      'null',
      '123',
      '[]',
      JSON.stringify({ op: 'ping', id: 'req-1' }),
      JSON.stringify({ op: 'does-not-exist' }),
      JSON.stringify({ op: 'exit' }),
    ]

    async function* inputStream() {
      // Split across multiple chunks including Uint8Array and string
      const joined = `${lines.join('\n')}\n`
      yield new TextEncoder().encode(joined.slice(0, 25))
      yield joined.slice(25)
    }

    const reader = createFrameReader()
    const frames: Array<Record<string, unknown>> = []
    const { ok } = await serveTinker({
      boot: false,
      input: inputStream(),
      write: (text) => {
        for (const item of reader.push(text)) {
          if ('frame' in item) frames.push(item.frame as Record<string, unknown>)
        }
      },
    })

    expect(ok).toBe(true)
    expect(frames[0]?.type).toBe('ready')
    expect(frames[0]?.protocol).toBe(PROTOCOL_VERSION)
    const errors = frames.filter(f => f.type === 'protocol-error')
    expect(errors).toHaveLength(5) // broken json, null, 123, [], unknown op
    expect(frames.some(f => f.type === 'pong' && f.id === 'req-1')).toBe(true)
  })
})

describe('tinker — serializer edge cases (cycles, limits, special numbers, non-Error throws)', () => {
  it('serializes NaN, ±Infinity, -0, BigInt, Invalid Date, Uint8Array, cyclic graphs & enforces depth/item/string/node limits', () => {
    expect(serialize(Number.NaN)).toEqual({ t: 'number', v: 'NaN' })
    expect(serialize(Number.POSITIVE_INFINITY)).toEqual({ t: 'number', v: 'Infinity' })
    expect(serialize(Number.NEGATIVE_INFINITY)).toEqual({ t: 'number', v: '-Infinity' })
    expect(serialize(-0)).toEqual({ t: 'number', v: '-0' })
    expect(serialize(12345678901234567890n)).toEqual({ t: 'bigint', v: '12345678901234567890' })
    expect(serialize(new Date('invalid'))).toEqual({ t: 'date', v: null })
    expect(serialize(new Uint8Array([0xDE, 0xAD]))).toEqual({ t: 'bytes', ctor: 'Uint8Array', length: 2, hex: 'dead' })

    // String truncation
    expect(serialize('abcdef', { limits: { maxString: 3 } })).toEqual({ t: 'string', v: 'abc', truncated: 3 })

    // Circular object -> ref back to id 1
    const cyclic: Record<string, unknown> = { a: 1 }
    cyclic.self = cyclic
    const s = serialize(cyclic)
    expect(s.t).toBe('object')
    if (s.t === 'object') {
      expect(s.entries[1]).toEqual(['self', { t: 'ref', id: s.id }])
    }

    // Depth limit cut
    const deep = { a: { b: { c: 1 } } }
    const cutDepth = serialize(deep, { limits: { maxDepth: 1 } })
    expect(cutDepth.t).toBe('object')
    if (cutDepth.t === 'object') {
      expect(cutDepth.entries[0]?.[1]).toEqual({ t: 'cut', reason: 'depth', ctor: 'Object' })
    }

    // Array maxItems records `more`
    const arr = serialize([1, 2, 3, 4, 5], { limits: { maxItems: 2 } })
    expect(arr.t === 'array' && arr.more === 3 && arr.items.length === 2).toBe(true)

    // Throwing getter inside object does not crash serialize
    const host = Object.defineProperty({}, 'boom', {
      enumerable: true,
      get() { throw new Error('getter failed') },
    })
    const hostSer = serialize(host)
    expect(hostSer.t).toBe('object')
    if (hostSer.t === 'object') {
      expect(hostSer.entries[0]?.[1].t).toBe('error')
    }

    // TinkerPreview & serializeThrown for non-Error values
    expect(serialize(new TinkerPreview('html', '<p>hi</p>', 'Preview'))).toMatchObject({ t: 'html', kind: 'html', title: 'Preview', html: '<p>hi</p>' })
    const thrown = serializeThrown({ code: 42 })
    expect(thrown.t).toBe('error')
    expect(thrown.name).toBe('Thrown')
    expect(thrown.cause?.t).toBe('object')
    expect(parseStack(undefined)).toEqual([])
  })
})

describe('tinker — magic comment tokenization & expression parsing edge cases', () => {
  it('handles regex vs division, nested template literals, destructuring, and preserves exact line count', () => {
    expect(hasMagicComments('const x = 1')).toBe(false)

    // Regex containing //? must NOT be treated as a magic comment
    const regexCode = 'const re = /\\/\\/\\?/\nconst x = 10 / 2 //?'
    const inst = instrumentMagicComments(regexCode)
    expect(inst.probes).toEqual([{ line: 1, kind: 'value' }])
    expect(inst.code.split('\n')).toHaveLength(regexCode.split('\n').length)

    // Template literal containing nested ${`//?`} must NOT be rewritten
    const tplCode = 'const s = `a ${`//?`} b`\nconst { a: alias, b = 2 } = obj //?'
    const instTpl = instrumentMagicComments(tplCode)
    expect(instTpl.probes).toEqual([{ line: 1, kind: 'value' }])
    expect(instTpl.code).toContain('{ alias, b }')

    // Inline chain probe /*?.length*/ and timing probe //?.
    const chain = 'items.filter(x => x > 0)/*?.length*/.map(x => x * 2) //?.'
    const instChain = instrumentMagicComments(chain)
    expect(instChain.probes).toHaveLength(2)
    expect(instChain.code).toContain('__v => __v.length')
    expect(instChain.code).toContain('__tinkerTime')

    // Non-expression statements (if / for) with //? are safely left untouched
    const ctrl = 'if (true) { x = 1 } //?'
    const instCtrl = instrumentMagicComments(ctrl)
    expect(instCtrl.probes).toEqual([])
    expect(tokenize('a / b / c').filter(t => t.type === 'regex')).toHaveLength(0)
    expect(tokenize('return /foo\\/bar/gi').some(t => t.type === 'regex')).toBe(true)
  })
})

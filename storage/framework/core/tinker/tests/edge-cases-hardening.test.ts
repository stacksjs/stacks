import { describe, expect, test } from 'bun:test'
import {
  createFrameReader,
  encodeFrame,
  FRAME_MARKER,
  originalOffset,
  relationsOf,
  serialize,
  serveTinker,
  settledOffset,
  settleTopLevel,
  TinkerPreview,
  unsettleText,
} from '../src'

describe('@stacksjs/tinker hardening edge cases', () => {
  test('createFrameReader treats non-object and typeless JSON after FRAME_MARKER as stray, supports CRLF and oversized frames', () => {
    const reader = createFrameReader()
    const bigText = 'x'.repeat(120_000)
    const raw = `${FRAME_MARKER}null\n`
      + `${FRAME_MARKER}42\n`
      + `${FRAME_MARKER}[]\n`
      + `${FRAME_MARKER}{"missingType":true}\n`
      + `${FRAME_MARKER}{"type":"pong","id":"crlf"}\r\n`
      + encodeFrame({ type: 'protocol-error', id: 'big', message: bigText })

    const out: Array<{ frame: unknown } | { stray: string }> = []
    for (let i = 0; i < raw.length; i += 4096) {
      out.push(...reader.push(raw.slice(i, i + 4096)))
    }
    out.push(...reader.flush())

    expect(out).toHaveLength(6)
    expect('stray' in out[0]!).toBe(true)
    expect('stray' in out[1]!).toBe(true)
    expect('stray' in out[2]!).toBe(true)
    expect('stray' in out[3]!).toBe(true)
    expect(out[4]).toEqual({ frame: { type: 'pong', id: 'crlf' } })
    expect(out[5]).toEqual({ frame: { type: 'protocol-error', id: 'big', message: bigText } })
  })

  test('serveTinker preserves request id on unknown/invalid ops, handles split UTF-8 bytes without trailing newline, and supports once mode', async () => {
    const req1 = `${JSON.stringify({ op: 'unknown-op', id: 'u1' })}\n`
    const req2 = `${JSON.stringify({ op: 'eval', id: 'bad-eval' })}\n`
    const req3 = JSON.stringify({ op: 'eval', id: 'utf8', code: `'héllo 🚀'` }) // no trailing newline!
    const bytes = new TextEncoder().encode(req1 + req2 + req3)

    // Split directly in the middle of the 4-byte emoji UTF-8 sequence
    const splitAt = bytes.length - 4
    async function* splitUtf8Input() {
      yield bytes.subarray(0, splitAt)
      yield bytes.subarray(splitAt)
    }

    const reader = createFrameReader()
    const frames: Array<Record<string, unknown>> = []
    const { ok } = await serveTinker({
      boot: false,
      input: splitUtf8Input(),
      write: (text) => {
        for (const item of reader.push(text)) {
          if ('frame' in item) frames.push(item.frame as Record<string, unknown>)
        }
      },
    })

    expect(ok).toBe(true)
    expect(frames.some(f => f.type === 'protocol-error' && f.id === 'u1')).toBe(true)
    expect(frames.some(f => f.type === 'protocol-error' && f.id === 'bad-eval')).toBe(true)
    const resultFrame = frames.find(f => f.type === 'result' && f.id === 'utf8') as { value?: { t: string, v: string } } | undefined
    expect(resultFrame?.value).toEqual({ t: 'string', v: 'héllo 🚀' })

    // once mode: failing expression returns ok: false
    const onceFrames: Array<Record<string, unknown>> = []
    const onceReader = createFrameReader()
    const onceRes = await serveTinker({
      boot: false,
      once: 'throw new Error("once-boom")',
      write: (text) => {
        for (const item of onceReader.push(text)) {
          if ('frame' in item) onceFrames.push(item.frame as Record<string, unknown>)
        }
      },
    })
    expect(onceRes.ok).toBe(false)
    expect(onceFrames.some(f => f.type === 'error')).toBe(true)
  })

  test('settleTopLevel respects opaque scopes, Promise.all, .then(), void, object literals, offset mapping, and unsettleText', () => {
    // Opaque function body, Promise.all args, .then receiver, void, existing await are not double-wrapped
    const untouched = [
      'function f() { return fetchData() }',
      'const arrow = () => fetchData()',
      'await fetchData()',
      'void fetchData()',
      'fetchData().then(x => x)',
    ]
    for (const snippet of untouched) {
      const res = settleTopLevel(snippet)
      if (snippet.startsWith('function') || snippet.startsWith('const arrow') || snippet.startsWith('await') || snippet.startsWith('void')) {
        expect(res.code).not.toContain('__tinkerPending(fetchData()')
      }
      else {
        // .then() receiver is not settled, though outer .then() call itself may be settled
        expect(res.code).not.toContain('__tinkerPending(fetchData())')
      }
    }

    // Promise.all arguments are NOT individually settled
    const pall = settleTopLevel('Promise.all([a(), b()])')
    expect(pall.code).not.toContain('__tinkerPending(a())')
    expect(pall.code).not.toContain('__tinkerPending(b())')

    // Object literal starting with `{` settles calls inside it and preserves line count
    const objSnippet = '{ count: getCount(),\n  name: getName() }'
    const settledObj = settleTopLevel(objSnippet)
    expect(settledObj.code).toContain('__tinkerPending(getCount())')
    expect(settledObj.code).toContain('__tinkerPending(getName())')
    expect(settledObj.code.split('\n')).toHaveLength(objSnippet.split('\n').length)

    // Offset round-trip mapping across edits
    const src = 'const x = load()\nx.name'
    const settled = settleTopLevel(src)
    expect(settled.edits.length).toBeGreaterThan(0)
    for (let i = 0; i <= src.length; i++) {
      const mapped = settledOffset(settled.edits, i)
      expect(originalOffset(settled.edits, mapped)).toBe(i)
    }

    // Unparseable code returns untouched
    const broken = 'const = {{{'
    expect(settleTopLevel(broken)).toEqual({ code: broken, edits: [] })

    // unsettleText cleans runtime wrapper out of engine messages
    expect(unsettleText('Cannot read properties of undefined (reading __tinkerPending(user) ? await __tinkerTake() : __tinkerTake())'))
      .toBe('Cannot read properties of undefined (reading user)')
  })

  test('serialize handles Uint8Array byteOffset slices, cyclic Map/Set, null-prototype objects, throwing describers, maxNodes, and oversized HTML', () => {
    // Subarray with non-zero byteOffset must serialize ONLY the sliced bytes
    const full = new Uint8Array([0xAA, 0xBB, 0xCC, 0xDD, 0xEE])
    const slice = full.subarray(2, 4)
    expect(serialize(slice)).toEqual({
      t: 'bytes',
      ctor: 'Uint8Array',
      length: 2,
      hex: 'ccdd',
    })

    // Cyclic Map and Set
    const cyclicMap = new Map<unknown, unknown>()
    cyclicMap.set('self', cyclicMap)
    cyclicMap.set('extra', 1)
    const serMap = serialize(cyclicMap, { limits: { maxItems: 1 } })
    expect(serMap.t).toBe('map')
    if (serMap.t === 'map') {
      expect(serMap.more).toBe(1)
      expect(serMap.entries[0]?.[1]).toEqual({ t: 'ref', id: serMap.id })
    }

    const cyclicSet = new Set<unknown>()
    cyclicSet.add(cyclicSet)
    const serSet = serialize(cyclicSet)
    expect(serSet.t).toBe('set')
    if (serSet.t === 'set') {
      expect(serSet.items[0]).toEqual({ t: 'ref', id: serSet.id })
    }

    // Null-prototype object
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { k: 1 })
    const serNullProto = serialize(nullProto)
    expect(serNullProto.t === 'object' && serNullProto.ctor === 'null prototype').toBe(true)

    // Throwing custom describer falls back safely
    const fallback = serialize({ ok: true }, {
      describers: [() => { throw new Error('describer boom') }],
    })
    expect(fallback.t).toBe('object')

    // maxNodes stops wide trees cleanly
    const wide = Array.from({ length: 100 }, (_, i) => ({ i }))
    const capped = serialize(wide, { limits: { maxNodes: 10 } })
    expect(capped.t).toBe('array')
    if (capped.t === 'array') {
      expect(capped.items.length).toBeLessThan(100)
      expect(capped.more).toBeGreaterThan(0)
    }

    // Oversized TinkerPreview HTML truncates at 2_000_000 chars
    const hugeHtml = new TinkerPreview('html', 'a'.repeat(2_000_050), 'Huge')
    const serHtml = serialize(hugeHtml)
    expect(serHtml.t).toBe('html')
    if (serHtml.t === 'html') {
      expect(serHtml.html.length).toBe(2_000_000)
      expect(serHtml.truncated).toBe(50)
    }

    // relationsOf flattens string, array, object, and morph declarations
    const rels = relationsOf({
      hasMany: ['Post', { model: 'Comment', relationName: 'authoredComments' }],
      belongsTo: 'Team',
      morphMany: { tags: 'Tag' },
    })
    expect(rels).toEqual([
      { kind: 'hasMany', model: 'Post' },
      { kind: 'hasMany', model: 'Comment', name: 'authoredComments' },
      { kind: 'belongsTo', model: 'Team' },
      { kind: 'morphMany', model: 'Tag', name: 'tags' },
    ])
  })
})

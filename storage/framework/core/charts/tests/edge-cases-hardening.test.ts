import { afterEach, describe, expect, it } from 'bun:test'
import {
  Chart,
  DEFAULT_PALETTE,
  niceTicks,
  paletteColor,
  withAlpha,
} from '../src/index'
import { resolveCanvasCssSize } from '../src/sizing'

function createMockCanvas(width = 400, height = 240) {
  const ops: Array<{ op: string, args: unknown[] }> = []
  const ctx = {
    canvas: null as unknown,
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineJoin: 'miter',
    lineCap: 'butt',
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    setTransform: (...args: unknown[]) => ops.push({ op: 'setTransform', args }),
    clearRect: (...args: unknown[]) => ops.push({ op: 'clearRect', args }),
    save: () => ops.push({ op: 'save', args: [] }),
    restore: () => ops.push({ op: 'restore', args: [] }),
    beginPath: () => ops.push({ op: 'beginPath', args: [] }),
    closePath: () => ops.push({ op: 'closePath', args: [] }),
    moveTo: (...args: unknown[]) => ops.push({ op: 'moveTo', args }),
    lineTo: (...args: unknown[]) => ops.push({ op: 'lineTo', args }),
    bezierCurveTo: (...args: unknown[]) => ops.push({ op: 'bezierCurveTo', args }),
    quadraticCurveTo: (...args: unknown[]) => ops.push({ op: 'quadraticCurveTo', args }),
    arc: (...args: unknown[]) => ops.push({ op: 'arc', args }),
    rect: (...args: unknown[]) => ops.push({ op: 'rect', args }),
    stroke: () => ops.push({ op: 'stroke', args: [] }),
    fill: () => ops.push({ op: 'fill', args: [] }),
    fillRect: (...args: unknown[]) => ops.push({ op: 'fillRect', args }),
    strokeRect: (...args: unknown[]) => ops.push({ op: 'strokeRect', args }),
    fillText: (...args: unknown[]) => ops.push({ op: 'fillText', args }),
    setLineDash: (...args: unknown[]) => ops.push({ op: 'setLineDash', args }),
    translate: (...args: unknown[]) => ops.push({ op: 'translate', args }),
    measureText: (text: string) => ({ width: text.length * 7 }),
  }
  const listeners = new Map<string, Set<(...args: any[]) => void>>()
  const canvas = {
    width,
    height,
    clientWidth: width,
    clientHeight: height,
    style: {} as Record<string, string>,
    parentElement: null,
    getBoundingClientRect: () => ({ width, height, left: 0, top: 0 }),
    getContext: (kind: string) => (kind === '2d' ? ctx : null),
    addEventListener: (ev: string, fn: (...args: any[]) => void) => {
      const set = listeners.get(ev) ?? new Set()
      set.add(fn)
      listeners.set(ev, set)
    },
    removeEventListener: (ev: string, fn: (...args: any[]) => void) => {
      listeners.get(ev)?.delete(fn)
    },
    dispatch: (ev: string, payload: unknown) => {
      for (const fn of listeners.get(ev) ?? [])
        fn(payload)
    },
  }
  ctx.canvas = canvas
  return { canvas, ctx, ops, listeners }
}

describe('charts hardening edge cases', () => {
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')

  afterEach(() => {
    if (originalDocument)
      Object.defineProperty(globalThis, 'document', originalDocument)
    else
      Reflect.deleteProperty(globalThis, 'document')
    if (originalWindow)
      Object.defineProperty(globalThis, 'window', originalWindow)
    else
      Reflect.deleteProperty(globalThis, 'window')
  })

  it('hardens paletteColor and withAlpha against negative/NaN indices, malformed hex, CSS injection, and out-of-range alpha', () => {
    expect(paletteColor(-1)).toBe(DEFAULT_PALETTE[DEFAULT_PALETTE.length - 1])
    expect(paletteColor(Number.NaN)).toBe(DEFAULT_PALETTE[0])
    expect(paletteColor(Number.POSITIVE_INFINITY)).toBe(DEFAULT_PALETTE[0])

    // Partial-hex strings must not parse via parseInt prefix matching
    expect(withAlpha('#1g2h3i', 0.5)).toBe('#1g2h3i')
    expect(withAlpha('#12z', 0.5)).toBe('#12z')

    // Clamps alpha to [0, 1] and defaults NaN alpha to 1
    expect(withAlpha('#3b82f6', Number.NaN)).toBe('rgba(59, 130, 246, 1)')
    expect(withAlpha('#3b82f6', -0.5)).toBe('rgba(59, 130, 246, 0)')
    expect(withAlpha('#3b82f6', 2.5)).toBe('rgba(59, 130, 246, 1)')

    // Rejects malformed/injected rgb() strings instead of blindly replacing ')'
    expect(withAlpha('rgb(10, 20, 30); background: url(evil)', 0.5)).toBe('rgb(10, 20, 30); background: url(evil)')
    expect(withAlpha('rgb(10, 20, 30)', 0.5)).toBe('rgba(10, 20, 30, 0.5)')
  })

  it('guards resolveCanvasCssSize and niceTicks against NaN, Infinity, and extreme tick counts', () => {
    const infContainer = resolveCanvasCssSize({ width: 300, height: 150 }, { width: Number.POSITIVE_INFINITY, height: 200 }, { responsive: true })
    expect(infContainer).toEqual({ width: 300, height: 150 })

    const infCanvasH = resolveCanvasCssSize({ width: 300, height: Number.POSITIVE_INFINITY }, { width: 600, height: 300 }, { responsive: true })
    expect(Number.isFinite(infCanvasH.width)).toBe(true)
    expect(Number.isFinite(infCanvasH.height)).toBe(true)
    expect(infCanvasH).toEqual({ width: 600, height: 300 })

    const nanCanvas = resolveCanvasCssSize({ width: Number.NaN, height: -10 }, undefined, { responsive: false })
    expect(nanCanvas).toEqual({ width: 0, height: 0 })

    // Extreme or non-finite count must stay bounded and finite
    const hugeTicks = niceTicks(0, 100, Number.POSITIVE_INFINITY)
    expect(hugeTicks.length).toBeGreaterThan(0)
    expect(hugeTicks.length).toBeLessThanOrEqual(20)

    const capTicks = niceTicks(0, 100, 1_000_000)
    expect(capTicks.length).toBeLessThanOrEqual(150)

    const nanCountTicks = niceTicks(0, 100, Number.NaN)
    expect(nanCountTicks.length).toBeGreaterThanOrEqual(2)
  })

  it('skips non-finite bar values without poisoning stacked bars and handles inverted/NaN scale bounds', () => {
    const mock = createMockCanvas(400, 240)
    const chart = new Chart(mock.ctx as never, {
      type: 'bar',
      data: {
        labels: ['Q1', 'Q2'],
        datasets: [
          { label: 'First', data: [Number.NaN, Number.POSITIVE_INFINITY] },
          { label: 'Second', data: [-25, -40] },
        ],
      },
      options: {
        responsive: false,
        scales: {
          y: { stacked: true, min: 100, max: -100 }, // inverted min/max
        },
      },
    })

    // Every fillRect call must have finite coordinates and dimensions (no NaN poisoning from dataset 0)
    const fillRects = mock.ops.filter(o => o.op === 'fillRect')
    expect(fillRects.length).toBeGreaterThan(0)
    for (const op of fillRects) {
      for (const arg of op.args as number[]) {
        expect(Number.isFinite(arg)).toBe(true)
      }
    }

    // Hit items only include finite values from dataset 1
    const hitItems = (chart as any).hitItems as Array<{ datasetIndex: number, y: number, value: number }>
    expect(hitItems).toHaveLength(2)
    expect(hitItems.every(item => item.datasetIndex === 1 && Number.isFinite(item.y) && Number.isFinite(item.value))).toBe(true)
    chart.destroy()

    // NaN scale min/max are ignored gracefully
    const mock2 = createMockCanvas(300, 200)
    const chart2 = new Chart(mock2.ctx as never, {
      type: 'line',
      data: { labels: ['A', 'B'], datasets: [{ label: 'S', data: [10, 20] }] },
      options: { responsive: false, scales: { y: { min: Number.NaN, max: Number.POSITIVE_INFINITY } } },
    })
    const hitItems2 = (chart2 as any).hitItems as Array<{ x: number, y: number }>
    expect(hitItems2.every(item => Number.isFinite(item.x) && Number.isFinite(item.y))).toBe(true)
    chart2.destroy()
  })

  it('guards radial charts against tiny canvas, invalid cutouts, Infinity slices, and keeps tooltip text XSS-safe', () => {
    // Tiny canvas where radius <= 0 skips drawing without crashing or emitting negative radii
    const tiny = createMockCanvas(10, 10)
    const tinyPie = new Chart(tiny.ctx as never, {
      type: 'doughnut',
      data: { labels: ['A', 'B'], datasets: [{ data: [50, 50] }] },
      options: { responsive: false, cutout: '150%' },
    })
    expect((tinyPie as any).hitItems).toHaveLength(0)
    tinyPie.destroy()

    // Invalid cutouts ('abc%', '-20%', '150%') and Infinity slice values never produce NaN hitItems
    const radial = createMockCanvas(300, 300)
    const pie = new Chart(radial.ctx as never, {
      type: 'doughnut',
      data: { labels: ['Inf', 'Ok', 'NaN'], datasets: [{ data: [Number.POSITIVE_INFINITY, 40, Number.NaN] }] },
      options: { responsive: false, cutout: 'abc%' },
    })
    const pieHits = (pie as any).hitItems as Array<{ x: number, y: number }>
    expect(pieHits.length).toBe(3)
    expect(pieHits.every(h => Number.isFinite(h.x) && Number.isFinite(h.y))).toBe(true)
    pie.destroy()

    // The first slice starts at 12 o'clock and runs clockwise, as in Chart.js:
    // of two equal halves, the first is the right one.
    const halves = createMockCanvas(300, 300)
    const halvesPie = new Chart(halves.ctx as never, {
      type: 'pie',
      data: { labels: ['First', 'Second'], datasets: [{ data: [1, 1] }] },
      options: { responsive: false },
    })
    const [first, second] = (halvesPie as any).hitItems as Array<{ x: number, y: number }>
    expect(first!.x).toBeGreaterThan(second!.x)
    expect(Math.abs(first!.y - second!.y)).toBeLessThan(1e-6)
    halvesPie.destroy()

    // Tooltip never uses innerHTML; XSS payloads stay literal textContent / TextNode
    const appended: any[] = []
    let innerHtmlWritten = false
    const makeNode = (tag: string) => {
      const node: any = {
        tag,
        style: {} as Record<string, string>,
        textContent: '',
        offsetWidth: 100,
        offsetHeight: 30,
        children: [] as any[],
        parentNode: null as any,
        setAttribute() {},
        appendChild(child: any) {
          child.parentNode = this
          this.children.push(child)
          return child
        },
        append(...children: any[]) {
          for (const c of children) this.appendChild(c)
        },
        removeChild(child: any) {
          const idx = this.children.indexOf(child)
          if (idx >= 0) this.children.splice(idx, 1)
        },
      }
      Object.defineProperty(node, 'innerHTML', {
        set() { innerHtmlWritten = true },
        get() { return '' },
      })
      return node
    }

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { devicePixelRatio: Number.NaN, innerWidth: 800, innerHeight: 600 },
    })
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        createElement: (tag: string) => makeNode(tag),
        createTextNode: (text: string) => ({ text }),
        body: {
          appendChild: (node: any) => {
            node.parentNode = { removeChild: () => {} }
            appended.push(node)
          },
        },
      },
    })

    const xssPayload = '<img src=x onerror=alert(1)>'
    const mock = createMockCanvas(400, 240)
    const chart = new Chart(mock.ctx as never, {
      type: 'line',
      data: {
        labels: [xssPayload, 'Safe'],
        datasets: [{ label: xssPayload, data: [10, 20] }],
      },
      options: { responsive: false },
    })

    const hit = ((chart as any).hitItems as Array<{ x: number, y: number }>)[0]!
    mock.canvas.dispatch('mousemove', { clientX: hit.x, clientY: hit.y })

    expect(innerHtmlWritten).toBe(false)
    expect(appended).toHaveLength(1)
    expect(appended[0].children[0]?.textContent).toBe(xssPayload)
    expect(appended[0].children.some((c: any) => typeof c.text === 'string' && c.text.includes(xssPayload))).toBe(true)
    chart.destroy()
  })
})

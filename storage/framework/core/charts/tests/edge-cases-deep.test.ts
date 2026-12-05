import { describe, expect, it } from 'bun:test'
import {
  Chart,
  DEFAULT_PALETTE,
  formatTick,
  niceTicks,
  paletteColor,
  registerables,
  withAlpha,
} from '../src/index'
import { resolveCanvasCssSize } from '../src/sizing'

function createMockCanvas(width = 400, height = 200) {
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
  const listeners = new Map<string, Set<Function>>()
  const canvas = {
    width,
    height,
    clientWidth: width,
    clientHeight: height,
    style: {} as Record<string, string>,
    parentElement: null,
    getBoundingClientRect: () => ({ width, height, left: 0, top: 0 }),
    getContext: (kind: string) => (kind === '2d' ? ctx : null),
    addEventListener: (ev: string, fn: Function) => {
      const set = listeners.get(ev) ?? new Set()
      set.add(fn)
      listeners.set(ev, set)
    },
    removeEventListener: (ev: string, fn: Function) => {
      listeners.get(ev)?.delete(fn)
    },
  }
  ctx.canvas = canvas
  return { canvas, ctx, ops, listeners }
}

describe('charts — ticks, colors & responsive canvas sizing edge cases', () => {
  it('handles inverted, equal, negative, NaN, and Infinity bounds in niceTicks and formatTick', () => {
    expect(niceTicks(Number.NaN, 10)).toEqual([0])
    expect(niceTicks(5, Number.POSITIVE_INFINITY)).toEqual([5])
    expect(niceTicks(10, 10)).toEqual([10])
    expect(niceTicks(20, 10)).toEqual([20])

    const negTicks = niceTicks(-100, -10, 5)
    expect(negTicks.length).toBeGreaterThanOrEqual(2)
    expect(negTicks[0]!).toBeLessThanOrEqual(-100)
    expect(negTicks.at(-1)!).toBeGreaterThanOrEqual(-10)

    expect(formatTick(Number.NaN)).toBe('')
    expect(formatTick(Number.POSITIVE_INFINITY)).toBe('')
    expect(formatTick(0)).toBe('0')
    expect(formatTick(-42)).toBe('-42')
    expect(formatTick(3.14159)).toBe('3.14')
    expect(formatTick(1_500_000_000)).toContain('B')
    expect(formatTick(2_500)).toContain('K')
  })

  it('cycles paletteColor deterministically, handles withAlpha formats, and resolves responsive canvas sizes', () => {
    expect(paletteColor(0)).toBe(DEFAULT_PALETTE[0])
    expect(paletteColor(DEFAULT_PALETTE.length)).toBe(DEFAULT_PALETTE[0])
    expect(withAlpha('#3b82f6', 0.25)).toBe('rgba(59, 130, 246, 0.25)')
    expect(withAlpha('rgb(10, 20, 30)', 0.5)).toBe('rgba(10, 20, 30, 0.5)')
    expect(withAlpha('hsl(120, 50%, 50%)', 0.5)).toBe('hsl(120, 50%, 50%)')

    // Non-responsive or missing/zero-width container returns canvas unchanged
    expect(resolveCanvasCssSize({ width: 300, height: 150 }, { width: 800, height: 400 }, { responsive: false }))
      .toEqual({ width: 300, height: 150 })
    expect(resolveCanvasCssSize({ width: 300, height: 150 }, { width: 0, height: 400 }, { responsive: true }))
      .toEqual({ width: 300, height: 150 })
    // Responsive with maintainAspectRatio=false fills container
    expect(resolveCanvasCssSize({ width: 300, height: 150 }, { width: 800, height: 250 }, { responsive: true, maintainAspectRatio: false }))
      .toEqual({ width: 800, height: 250 })
    // Fallback aspect ratio = 2 when canvas height is 0
    expect(resolveCanvasCssSize({ width: 0, height: 0 }, { width: 600, height: 0 }, { responsive: true }))
      .toEqual({ width: 600, height: 300 })

    expect(Array.isArray(registerables)).toBe(true)
    expect(() => Chart.register(...registerables)).not.toThrow()
  })
})

describe('charts — Chart rendering with empty series, NaN gaps, single points, negative/stacked bars & radial charts', () => {
  it('renders empty datasets, all-NaN series, single points, and negative stacked bars without throwing', () => {
    // Empty line chart
    const c1 = createMockCanvas()
    const emptyChart = new Chart(c1.ctx as never, {
      type: 'line',
      data: { labels: [], datasets: [] },
      options: { responsive: false },
    })
    expect(c1.ops.some(o => o.op === 'clearRect')).toBe(true)
    emptyChart.destroy()
    expect(c1.listeners.get('mousemove')?.size ?? 0).toBe(0)

    // Line chart with NaN, Infinity, single isolated point, and negative values
    const c2 = createMockCanvas()
    const lineChart = new Chart(c2.ctx as never, {
      type: 'line',
      data: {
        labels: ['A', 'B', 'C', 'D'],
        datasets: [{ label: 'Temp', data: [Number.NaN, -15, Number.POSITIVE_INFINITY, 10], fill: true, tension: 0.4 }],
      },
      options: { responsive: false, scales: { y: { beginAtZero: false } } },
    })
    // Isolated finite points render dot markers (arc)
    expect(c2.ops.some(o => o.op === 'arc')).toBe(true)
    lineChart.update()
    lineChart.destroy()

    // Single-point chart centers cleanly on X axis
    const c3 = createMockCanvas()
    const single = new Chart(c3.ctx as never, {
      type: 'line',
      data: { labels: ['Only'], datasets: [{ label: 'Solo', data: [42] }] },
      options: { responsive: false },
    })
    expect(c3.ops.some(o => o.op === 'arc')).toBe(true)
    single.destroy()

    // Stacked bar chart with mixed positive, negative, and NaN values
    const c4 = createMockCanvas()
    const stacked = new Chart(c4.ctx as never, {
      type: 'bar',
      data: {
        labels: ['Q1', 'Q2'],
        datasets: [
          { label: 'Profit', data: [100, -50] },
          { label: 'Adjust', data: [-20, Number.NaN] },
        ],
      },
      options: { responsive: false, scales: { y: { stacked: true } } },
    })
    expect(c4.ops.some(o => o.op === 'fillRect')).toBe(true)
    stacked.destroy()
  })

  it('renders pie/doughnut with empty, zero, and negative slices and throws when 2D context is unavailable', () => {
    const cPie = createMockCanvas()
    const pie = new Chart(cPie.ctx as never, {
      type: 'doughnut',
      data: { labels: ['Zero', 'Neg', 'Pos'], datasets: [{ label: 'Mix', data: [0, -10, 25] }] },
      options: { responsive: false, cutout: '50%' },
    })
    expect(cPie.ops.some(o => o.op === 'fill')).toBe(true)
    pie.destroy()

    // Null 2D context throws cleanly
    const brokenCanvas = {
      getContext: () => null,
    }
    expect(() => new Chart({ canvas: brokenCanvas } as never, {
      type: 'bar',
      data: { labels: [], datasets: [] },
    })).toThrow(/2D canvas context unavailable/)
  })
})

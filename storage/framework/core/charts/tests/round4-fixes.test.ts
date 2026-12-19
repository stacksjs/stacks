import { afterEach, describe, expect, it } from 'bun:test'
import { Chart, withAlpha } from '../src/index'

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

describe('@stacksjs/charts round 4 fixes', () => {
  const originalResizeObserver = globalThis.ResizeObserver
  const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver
    if (originalDocument)
      Object.defineProperty(globalThis, 'document', originalDocument)
    else
      Reflect.deleteProperty(globalThis, 'document')
    if (originalWindow)
      Object.defineProperty(globalThis, 'window', originalWindow)
    else
      Reflect.deleteProperty(globalThis, 'window')
  })

  it('destroys an existing Chart instance bound to the same canvas so observers and listeners do not leak', () => {
    let disconnected = 0
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {
        disconnected++
      }
    } as any

    const mock = createMockCanvas()
    const first = new Chart(mock.ctx as never, {
      type: 'line',
      data: { labels: ['A', 'B'], datasets: [{ label: 'S1', data: [1, 2] }] },
      options: { responsive: true },
    })
    expect(mock.listeners.get('mousemove')?.size).toBe(1)
    expect(Chart.instances.get(mock.canvas as never)).toBe(first)

    const second = new Chart(mock.ctx as never, {
      type: 'bar',
      data: { labels: ['A', 'B'], datasets: [{ label: 'S2', data: [3, 4] }] },
      options: { responsive: true },
    })

    expect(disconnected).toBe(1)
    expect(mock.listeners.get('mousemove')?.size).toBe(1)
    expect(Chart.instances.get(mock.canvas as never)).toBe(second)

    second.destroy()
    expect(disconnected).toBe(2)
    expect(mock.listeners.get('mousemove')?.size).toBe(0)
  })

  it('uses the hovered bar datasetIndex in mixed line+bar tooltips instead of hardcoded 0', () => {
    const appended: any[] = []
    const makeNode = (tag: string) => ({
      tag,
      style: {} as Record<string, string>,
      textContent: '',
      offsetWidth: 80,
      offsetHeight: 30,
      children: [] as any[],
      parentNode: null as any,
      setAttribute() {},
      appendChild(child: any) {
        child.parentNode = this
        this.children.push(child)
        return child
      },
      removeChild(child: any) {
        const idx = this.children.indexOf(child)
        if (idx >= 0) this.children.splice(idx, 1)
      },
    })
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { devicePixelRatio: 1, innerWidth: 1024, innerHeight: 768 },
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

    const mock = createMockCanvas(400, 240)
    const seenContexts: Array<{ datasetIndex: number, label: string | undefined, value: number }> = []
    const chart = new Chart(mock.ctx as never, {
      type: 'line',
      data: {
        labels: ['Jan', 'Feb'],
        datasets: [
          { label: 'Revenue Line', data: [100, 100] },
          { type: 'bar', label: 'Orders Bar', data: [10, 20] },
        ],
      },
      options: {
        responsive: false,
        plugins: {
          tooltip: {
            mode: 'nearest',
            callbacks: {
              label: (ctx) => {
                seenContexts.push({ datasetIndex: ctx.datasetIndex, label: ctx.dataset.label, value: ctx.parsed.y })
                return `${ctx.dataset.label}: ${ctx.parsed.y}`
              },
            },
          },
        },
      },
    })

    // Locate the recorded bar hit item for datasetIndex 1
    const hitItems = (chart as any).hitItems as Array<{ datasetIndex: number, dataIndex: number, x: number, y: number }>
    const barHit = hitItems.find(item => item.datasetIndex === 1 && item.dataIndex === 1)
    expect(barHit).toBeDefined()

    mock.canvas.dispatch('mousemove', { clientX: barHit!.x, clientY: barHit!.y })
    expect(seenContexts).toHaveLength(1)
    expect(seenContexts[0]).toEqual({ datasetIndex: 1, label: 'Orders Bar', value: 20 })

    chart.destroy()
  })

  it('renders pie/doughnut slice legends even when dataset has no label property', () => {
    const mock = createMockCanvas(400, 240)
    const chart = new Chart(mock.ctx as never, {
      type: 'doughnut',
      data: {
        labels: ['Direct', 'Organic', 'Referral'],
        datasets: [{ data: [50, 30, 20] }],
      },
      options: { responsive: false },
    })

    const drawnTexts = mock.ops
      .filter(op => op.op === 'fillText')
      .map(op => op.args[0])
    expect(drawnTexts).toContain('Direct')
    expect(drawnTexts).toContain('Organic')
    expect(drawnTexts).toContain('Referral')
    chart.destroy()
  })

  it('expands 3-digit and 4-digit hex shorthands in withAlpha without NaN', () => {
    expect(withAlpha('#fff', 0.2)).toBe('rgba(255, 255, 255, 0.2)')
    expect(withAlpha('#0f8', 0.5)).toBe('rgba(0, 255, 136, 0.5)')
    expect(withAlpha('#f08c', 0.3)).toBe('rgba(255, 0, 136, 0.3)')
    expect(withAlpha('#3b82f6', 0.25)).toBe('rgba(59, 130, 246, 0.25)')
    expect(withAlpha('#3b82f680', 0.4)).toBe('rgba(59, 130, 246, 0.4)')
    expect(withAlpha('#xyz', 0.5)).toBe('#xyz')
  })
})

it('anchors all-negative bars at zero inside the plot', () => {
  const mock = createMockCanvas()
  const chart = new Chart(mock.ctx as never, {
    type: 'bar',
    data: { datasets: [{ data: [-10, -5] }] },
    options: { layout: { padding: 0 }, plugins: { legend: { display: false } } },
  })
  expect(mock.ops.filter(op => op.op === 'fillRect').map(op => op.args[1])).toEqual([0, 0])
  chart.destroy()
})

it('sizes unlabeled bar stacks from the longest series and combined values', () => {
  const mock = createMockCanvas()
  const chart = new Chart(mock.ctx as never, {
    type: 'bar',
    data: { datasets: [{ data: [2] }, { data: [8, 5] }] },
    options: { scales: { y: { stacked: true } }, layout: { padding: 0 }, plugins: { legend: { display: false } } },
  })
  expect(mock.ops.filter(op => op.op === 'fillRect').map(op => op.args[3])).toEqual([48, 192, 120])
  chart.destroy()
})

it('keeps stacks on separate axes side by side with independent baselines', () => {
  const mock = createMockCanvas()
  const chart = new Chart(mock.ctx as never, {
    type: 'bar',
    data: { labels: ['A'], datasets: [{ data: [100] }, { data: [2], yAxisID: 'y1' }, { data: [8], yAxisID: 'y1' }] },
    options: { scales: { y: { stacked: true }, y1: { stacked: true } }, layout: { padding: 0 }, plugins: { legend: { display: false } } },
  })
  const bars = mock.ops.filter(op => op.op === 'fillRect')
  expect(bars.map(op => op.args[1])).toEqual([0, 192, 0])
  expect(bars[0]!.args[0]).not.toBe(bars[1]!.args[0])
  expect(bars[1]!.args[0]).toBe(bars[2]!.args[0])
  chart.destroy()
})

it('aligns unlabeled line series of different lengths by category index', () => {
  const mock = createMockCanvas()
  const chart = new Chart(mock.ctx as never, {
    type: 'line',
    data: { datasets: [{ data: [1, 2], pointRadius: 2 }, { data: [3, 4, 5], pointRadius: 2 }] },
    options: { layout: { padding: 0 }, plugins: { legend: { display: false } } },
  })
  expect(mock.ops.filter(op => op.op === 'arc').map(op => op.args[0])).toEqual([0, 200, 0, 200, 400])
  chart.destroy()
})

it('centers category labels over their corresponding bar groups', () => {
  const mock = createMockCanvas()
  const chart = new Chart(mock.ctx as never, {
    type: 'bar',
    data: { labels: ['Jan', 'Feb'], datasets: [{ data: [4, 5] }] },
    options: { plugins: { legend: { display: false } } },
  })
  const bars = mock.ops.filter(op => op.op === 'fillRect')
  const january = mock.ops.find(op => op.op === 'fillText' && op.args[0] === 'Jan')!
  const [left, , width] = bars[0]!.args as number[]
  expect(january.args[1]).toBeCloseTo(left! + width! / 2)
  chart.destroy()
})

it('ignores stale lifecycle calls after a replacement chart takes over a canvas', () => {
  const mock = createMockCanvas()
  const first = new Chart(mock.ctx as never, { type: 'bar', data: { datasets: [{ data: [10] }] } })
  const second = new Chart(mock.ctx as never, { type: 'line', data: { datasets: [{ data: [5] }] } })
  mock.ops.length = 0
  first.resize()
  first.update()
  first.destroy()
  expect(mock.ops).toHaveLength(0)
  expect(Chart.instances.get(mock.canvas as never)).toBe(second)
  second.destroy()
})

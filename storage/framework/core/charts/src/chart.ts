import type { ChartConfig, ChartData, ChartDataset, ChartOptions, ChartType, TooltipCallbackContext } from './types'
import { scaleBand } from '@ts-charts/scale'
import {
  arc as d3Arc,
  area as d3Area,
  curveLinear,
  curveMonotoneX,
  line as d3Line,
  pie as d3Pie,
} from '@ts-charts/shape'
import { paletteColor, withAlpha } from './colors'
import { formatTick, niceTicks } from './ticks'
import { resolveCanvasCssSize } from './sizing'

interface BandScale {
  (value: number): number
  domain: (d: number[]) => BandScale
  range: (r: [number, number]) => BandScale
  paddingInner: (p: number) => BandScale
  bandwidth: () => number
}

const createBandScale = scaleBand as unknown as () => BandScale

interface Box {
  x: number
  y: number
  w: number
  h: number
}

interface AxisLayout {
  ticks: number[]
  min: number
  max: number
}

interface HitItem {
  datasetIndex: number
  dataIndex: number
  x: number
  y: number
  label: string
  value: number
}

const DEFAULT_GRID_COLOR = 'rgba(148, 163, 184, 0.18)'
const DEFAULT_TEXT_COLOR = '#64748b'
const DEFAULT_BG = 'rgba(15, 23, 42, 0.92)'

/**
 * Chart.js-compatible adapter rendering to HTML5 Canvas.
 *
 * Supports the dashboard subset: line / bar / doughnut / pie, with
 * responsive sizing, scales (beginAtZero / stacked / grid / ticks /
 * y1 dual-axis), legends, and tooltip callbacks. Advanced features
 * (radar, animations, plugins) are no-ops rather than crashes.
 */
export class Chart {
  static instances: WeakMap<HTMLCanvasElement, Chart> = new WeakMap<HTMLCanvasElement, Chart>()

  /**
   * Compatibility no-op: chart.js requires `Chart.register(...registerables)`
   * before usage. We auto-register everything, so this is intentionally inert.
   */
  static register(..._items: unknown[]): void {
    // no-op
  }

  type: ChartType
  data: ChartData
  options: ChartOptions
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D

  private resizeObserver: ResizeObserver | null = null
  private hitItems: HitItem[] = []
  private plot: Box | null = null
  private activeIndex: number | null = null
  private tooltipEl: HTMLDivElement | null = null
  private boundMove = (e: MouseEvent) => this.handleMouseMove(e)
  private boundLeave = () => this.clearHover()
  private boundKey = (e: KeyboardEvent) => this.handleKeyDown(e)

  constructor(target: HTMLCanvasElement | CanvasRenderingContext2D, config: ChartConfig) {
    this.canvas = (typeof HTMLCanvasElement !== 'undefined' && target instanceof HTMLCanvasElement) ? target : (target as CanvasRenderingContext2D).canvas
    // Destroy any existing Chart bound to the same canvas so observers, listeners, and tooltip elements never leak.
    Chart.instances.get(this.canvas)?.destroy()
    const ctx = this.canvas.getContext('2d')
    if (!ctx)
      throw new Error('Chart: 2D canvas context unavailable')

    this.ctx = ctx
    this.type = config.type
    this.data = config.data
    this.options = config.options ?? {}

    Chart.instances.set(this.canvas, this)
    this.attachInteractions()
    this.observeResize()
    this.render()
  }

  update(): void {
    this.activeIndex = null
    this.hideTooltip()
    this.render()
  }

  resize(): void {
    this.render()
  }

  destroy(): void {
    if (Chart.instances.get(this.canvas) !== this)
      return

    if (this.resizeObserver) {
      this.resizeObserver.disconnect()
      this.resizeObserver = null
    }

    this.canvas.removeEventListener('mousemove', this.boundMove)
    this.canvas.removeEventListener('mouseleave', this.boundLeave)
    this.canvas.removeEventListener('keydown', this.boundKey)
    this.canvas.removeEventListener('blur', this.boundLeave)
    if (this.tooltipEl?.parentNode)
      this.tooltipEl.parentNode.removeChild(this.tooltipEl)
    this.tooltipEl = null
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height)
    Chart.instances.delete(this.canvas)
  }

  // ---------- internal ---------- //

  private observeResize(): void {
    if (this.options.responsive === false || typeof ResizeObserver === 'undefined')
      return

    this.resizeObserver = new ResizeObserver(() => this.render())
    this.resizeObserver.observe(this.canvas.parentElement ?? this.canvas)
  }

  private attachInteractions(): void {
    if (this.options.plugins?.tooltip?.enabled === false)
      return

    this.canvas.addEventListener('mousemove', this.boundMove)
    this.canvas.addEventListener('mouseleave', this.boundLeave)

    if (this.options.plugins?.tooltip?.crosshair) {
      this.canvas.addEventListener('keydown', this.boundKey)
      this.canvas.addEventListener('blur', this.boundLeave)
    }
  }

  private syncCanvasSize(): { width: number, height: number } {
    const rawDpr = typeof window !== 'undefined' ? window.devicePixelRatio : 1
    const dpr = Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 1
    const rect = this.canvas.getBoundingClientRect()
    const parentRect = this.canvas.parentElement?.getBoundingClientRect()
    const size = resolveCanvasCssSize(
      {
        width: rect.width || this.canvas.clientWidth || this.canvas.width,
        height: rect.height || this.canvas.clientHeight || this.canvas.height,
      },
      parentRect ? { width: parentRect.width, height: parentRect.height } : undefined,
      this.options,
    )
    const cssW = size.width
    const cssH = size.height
    if (this.options.responsive !== false) {
      this.canvas.style.display = 'block'
      this.canvas.style.width = `${cssW}px`
      this.canvas.style.height = `${cssH}px`
    }
    const w = Math.max(1, Math.floor(cssW * dpr))
    const h = Math.max(1, Math.floor(cssH * dpr))
    if (this.canvas.width !== w)
      this.canvas.width = w
    if (this.canvas.height !== h)
      this.canvas.height = h
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    return { width: cssW, height: cssH }
  }

  private render(): void {
    if (Chart.instances.get(this.canvas) !== this)
      return

    const { width, height } = this.syncCanvasSize()
    this.ctx.clearRect(0, 0, width, height)
    this.hitItems = []
    this.plot = null

    if (this.type === 'doughnut' || this.type === 'pie') {
      this.renderRadial(width, height)
      return
    }

    if (this.type === 'radar') {
      // Best-effort: fall back to a simple line chart layout for now.
      this.renderCartesian(width, height, 'line')
      return
    }

    this.renderCartesian(width, height, this.type)
  }

  // ---------- cartesian (line/bar) ---------- //

  private renderCartesian(width: number, height: number, type: ChartType): void {
    const labels = this.data.labels ?? []
    const datasets = this.data.datasets

    const legend = this.layoutLegend(width, height)
    const titleH = this.options.plugins?.title?.display ? 24 : 0
    const { x, y, y1 } = this.options.scales ?? {}
    const primarySide = y?.position === 'right' ? 'right' : 'left'
    const secondarySide = y1?.position === 'left' ? 'left' : 'right'
    const leftAxis = (primarySide === 'left' && y?.display !== false)
      || (secondarySide === 'left' && y1?.display !== false && this.hasRightAxis())
    const rightAxis = (primarySide === 'right' && y?.display !== false)
      || (secondarySide === 'right' && y1?.display !== false && this.hasRightAxis())
    const padding = this.options.layout?.padding
    const pad = typeof padding === 'number' ? { top: padding, bottom: padding, left: padding, right: padding } : padding
    const padTop = (pad?.top ?? 8) + titleH + (legend.position === 'top' ? legend.h : 0)
    const padBottom = (pad?.bottom ?? (x?.display === false ? 8 : 28)) + (legend.position === 'bottom' ? legend.h : 0)
    const padLeft = (pad?.left ?? (leftAxis ? 48 : 8)) + (legend.position === 'left' ? legend.w : 0)
    const padRight = (pad?.right ?? (rightAxis ? 56 : 16)) + (legend.position === 'right' ? legend.w : 0)

    const plot: Box = {
      x: padLeft,
      y: padTop,
      w: Math.max(1, width - padLeft - padRight),
      h: Math.max(1, height - padTop - padBottom),
    }
    this.plot = plot

    if (this.options.plugins?.title?.display && this.options.plugins.title.text) {
      const t = this.options.plugins.title
      this.ctx.fillStyle = t.color ?? DEFAULT_TEXT_COLOR
      this.ctx.font = `${t.font?.size ?? 14}px system-ui, sans-serif`
      this.ctx.textAlign = 'center'
      this.ctx.textBaseline = 'top'
      this.ctx.fillText(t.text ?? '', width / 2, 8)
    }

    this.drawLegend(legend, datasets)

    const yAxis = this.computeAxis(datasets.filter(d => (d.yAxisID ?? 'y') === 'y'), 'y')
    const yAxis1 = this.hasRightAxis() ? this.computeAxis(datasets.filter(d => d.yAxisID === 'y1'), 'y1') : null

    this.drawYAxis(plot, yAxis, 'y', primarySide)
    if (yAxis1)
      this.drawYAxis(plot, yAxis1, 'y1', secondarySide)
    this.drawXAxis(plot, labels)

    if (type === 'bar')
      this.drawBars(plot, labels, datasets, yAxis, yAxis1)
    else this.drawLines(plot, labels, datasets, yAxis, yAxis1)

    if (this.activeIndex !== null)
      this.drawCrosshair(plot)
  }

  private hasRightAxis(): boolean {
    return this.data.datasets.some(d => d.yAxisID === 'y1')
  }

  private categoryCount(): number {
    return this.data.datasets.reduce((count, ds) => Math.max(count, ds.data.length), this.data.labels?.length ?? 0)
  }

  private computeAxis(datasets: ChartDataset[], axisId: string): AxisLayout {
    const cfg = this.options.scales?.[axisId] ?? {}
    let min = Number.POSITIVE_INFINITY
    let max = Number.NEGATIVE_INFINITY

    if (cfg.stacked) {
      const count = this.categoryCount()

      for (let i = 0; i < count; i++) {
        let pos = 0
        let neg = 0

        for (const ds of datasets) {
          const value = ds.data[i] ?? 0
          const v = Number.isFinite(value) ? value : 0
          if (v >= 0)
            pos += v
          else neg += v
        }

        if (pos > max)
          max = pos
        if (neg < min)
          min = neg
      }
    }
    else {
      for (const ds of datasets) {
        for (const v of ds.data) {
          if (!Number.isFinite(v))
            continue

          if (v < min)
            min = v
          if (v > max)
            max = v
        }
      }
    }

    if (!Number.isFinite(min))
      min = 0
    if (!Number.isFinite(max))
      max = 1

    if (cfg.beginAtZero !== false) {
      min = Math.min(min, 0)
      max = Math.max(max, 0)
    }

    if (cfg.min !== undefined && Number.isFinite(cfg.min))
      min = cfg.min
    if (cfg.max !== undefined && Number.isFinite(cfg.max))
      max = cfg.max
    if (min > max)
      [min, max] = [max, min]

    if (min === max) {
      max = min + 1
    }

    const ticks = niceTicks(min, max, cfg.ticks?.maxTicksLimit ?? 6)
    // niceTicks always returns at least one element, but the type
    // system can't see that — fall back to the resolved domain so
    // downstream consumers always get concrete numbers.
    return { ticks, min: ticks[0] ?? min, max: ticks[ticks.length - 1] ?? max }
  }

  private drawYAxis(plot: Box, axis: AxisLayout, axisId: 'y' | 'y1', side: 'left' | 'right'): void {
    const cfg = this.options.scales?.[axisId] ?? {}
    if (cfg.display === false)
      return

    const showGrid = cfg.grid?.display ?? (axisId === 'y')
    const tickColor = cfg.ticks?.color === 'currentColor'
      ? getComputedStyle(this.canvas).color
      : cfg.ticks?.color ?? DEFAULT_TEXT_COLOR
    const gridColor = cfg.grid?.color ?? DEFAULT_GRID_COLOR

    this.ctx.save()
    this.ctx.font = `${cfg.ticks?.font?.size ?? 11}px system-ui, sans-serif`
    this.ctx.textBaseline = 'middle'

    if (showGrid) {
      this.ctx.strokeStyle = gridColor
      this.ctx.lineWidth = 1
      this.ctx.setLineDash(cfg.grid?.borderDash ?? [])
    }

    for (const tick of axis.ticks) {
      const y = this.scaleY(plot, axis, tick)

      if (showGrid) {
        this.ctx.beginPath()
        this.ctx.moveTo(plot.x, y)
        this.ctx.lineTo(plot.x + plot.w, y)
        this.ctx.stroke()
      }

      const label = cfg.ticks?.callback
        ? cfg.ticks.callback(tick, axis.ticks.indexOf(tick), axis.ticks)
        : formatTick(tick)
      this.ctx.fillStyle = tickColor
      this.ctx.textAlign = side === 'left' ? 'right' : 'left'
      const padding = cfg.ticks?.padding ?? 8
      const tx = side === 'left' ? plot.x - padding : plot.x + plot.w + padding
      this.ctx.fillText(String(label), tx, y)
    }

    this.ctx.restore()
  }

  private drawXAxis(plot: Box, labels: string[]): void {
    const cfg = this.options.scales?.x ?? {}
    const tickColor = cfg.ticks?.color ?? DEFAULT_TEXT_COLOR
    if (cfg.display === false || labels.length === 0)
      return

    this.ctx.save()
    this.ctx.font = `${cfg.ticks?.font?.size ?? 11}px system-ui, sans-serif`
    this.ctx.textBaseline = 'top'
    this.ctx.textAlign = 'center'
    this.ctx.fillStyle = tickColor

    const count = this.categoryCount()
    const band = this.type === 'bar' ? this.barBand(plot, count) : null
    const maxLabels = Math.min(labels.length, Math.max(2, Math.floor(plot.w / 60)))
    const step = Math.max(1, Math.floor(labels.length / maxLabels))

    for (let i = 0; i < labels.length; i += step) {
      const x = band ? band(i) + band.bandwidth() / 2 : this.scaleX(plot, count, i)
      this.ctx.fillText(labels[i] ?? '', x, plot.y + plot.h + 8)
    }

    this.ctx.restore()
  }

  /**
   * X-axis pixel mapping without per-point scale object allocation.
   * Matches linear interpolation across `[0, count - 1] -> [plot.x, plot.x + plot.w]`,
   * collapsing the single-point case to plot center.
   */
  private scaleX(plot: Box, count: number, i: number): number {
    if (count <= 1)
      return plot.x + plot.w / 2

    return plot.x + (i / (count - 1)) * plot.w
  }

  /**
   * Y-axis pixel mapping without per-point scale object allocation.
   * Inverts the canvas Y axis so larger values map toward `plot.y`.
   */
  private scaleY(plot: Box, axis: AxisLayout, value: number): number {
    const span = axis.max - axis.min
    if (span === 0)
      return plot.y + plot.h / 2

    return plot.y + plot.h - ((value - axis.min) / span) * plot.h
  }

  private drawLines(plot: Box, labels: string[], datasets: ChartDataset[], yAxis: AxisLayout, yAxis1: AxisLayout | null): void {
    const count = this.categoryCount()
    datasets.forEach((ds, idx) => {
      const axis = ds.yAxisID === 'y1' && yAxis1 ? yAxis1 : yAxis

      if (ds.type === 'bar') {
        this.drawBarSeries(plot, labels, [ds], yAxis, yAxis1, [idx])
        return
      }

      const color = (typeof ds.borderColor === 'string' ? ds.borderColor : null) ?? paletteColor(idx)
      const fillColor = ds.backgroundColor && typeof ds.backgroundColor === 'string'
        ? ds.backgroundColor
        : ds.fill ? withAlpha(color, 0.15) : null

      const points: Array<{ x: number, y: number, value: number }> = ds.data.map((v, i) => ({
        x: this.scaleX(plot, count, i),
        y: this.scaleY(plot, axis, v),
        value: v,
      }))

      if (points.length === 0)
        return

      const defined = (point: { value: number }) => Number.isFinite(point.value)

      // Chart.js's `tension` field controls smoothing. We map any
      // non-zero tension to d3-shape's `curveMonotoneX`, which is
      // visually closer to the Chart.js look than `curveCardinal`
      // and never overshoots, so axis grids stay tight.
      const curve = (ds.tension ?? 0) > 0 ? curveMonotoneX : curveLinear

      // Filled area under the line (Chart.js semantic: `fill: true`
      // floods between the line and the x-axis baseline).
      if (fillColor) {
        const baseline = plot.y + plot.h
        const areaGen = (d3Area())
          .defined(defined)
          .x((p: { x: number }) => p.x)
          .y0(() => baseline)
          .y1((p: { y: number }) => p.y)
          .curve(curve)
          .context(this.ctx)
        this.ctx.beginPath()
        areaGen(points)
        this.ctx.fillStyle = fillColor
        this.ctx.fill()
        areaGen.context(null)
      }

      // Line stroke through the same point set.
      const lineGen = (d3Line())
        .defined(defined)
        .x((p: { x: number }) => p.x)
        .y((p: { y: number }) => p.y)
        .curve(curve)
        .context(this.ctx)
      this.ctx.beginPath()
      lineGen(points)
      this.ctx.lineWidth = ds.borderWidth ?? 2
      this.ctx.strokeStyle = color
      this.ctx.lineJoin = 'round'
      this.ctx.lineCap = 'round'
      this.ctx.stroke()
      lineGen.context(null)

      points.forEach((p, i) => {
        if (!defined(p))
          return

        const before = points[i - 1]
        const after = points[i + 1]
        const isolated = (!before || !defined(before)) && (!after || !defined(after))
        const r = ds.pointRadius ?? (isolated ? 2 : 0)

        if (r > 0) {
          this.ctx.fillStyle = ds.pointBackgroundColor ?? color
          this.ctx.beginPath()
          this.ctx.arc(p.x, p.y, r, 0, Math.PI * 2)
          this.ctx.fill()
        }

        this.hitItems.push({
          datasetIndex: idx,
          dataIndex: i,
          x: p.x,
          y: p.y,
          label: labels[i] ?? String(i),
          value: p.value,
        })
      })
    })
  }

  private barBand(plot: Box, count: number) {
    const indices = Array.from({ length: count }, (_, i) => i)
    return createBandScale().domain(indices).range([plot.x, plot.x + plot.w]).paddingInner(0.3)
  }

  private drawBars(plot: Box, labels: string[], datasets: ChartDataset[], yAxis: AxisLayout, yAxis1: AxisLayout | null): void {
    this.drawBarSeries(plot, labels, datasets, yAxis, yAxis1)
  }

  private drawBarSeries(
    plot: Box,
    labels: string[],
    datasets: ChartDataset[],
    yAxis: AxisLayout,
    yAxis1: AxisLayout | null,
    datasetIndices?: number[],
  ): void {
    const count = this.categoryCount()
    if (count === 0)
      return

    // An unstacked series owns one slot. Stacked series share a slot
    // only with datasets that use the same numeric axis.
    const stacks = new Map<string, number>()
    let slotCount = 0
    const slots = datasets.map((ds) => {
      const axisId = ds.yAxisID === 'y1' ? 'y1' : 'y'
      if (!this.options.scales?.[axisId]?.stacked)
        return slotCount++

      const existing = stacks.get(axisId)
      if (existing !== undefined)
        return existing

      stacks.set(axisId, slotCount)
      return slotCount++
    })

    // Use `@ts-charts/scale`'s `scaleBand` to compute the per-category
    // band so the bar group width and gutter respect the same 0.3
    // padding ratio d3-scale uses by default. Each band is then split
    // among datasets in unstacked mode.
    const xBand = this.barBand(plot, count)
    const groupWidth = xBand.bandwidth() as number
    const barWidth = groupWidth / Math.max(1, slotCount)

    for (let i = 0; i < count; i++) {
      const cx = xBand(i) as number
      const positive: number[] = []
      const negative: number[] = []

      datasets.forEach((ds, dsIdx) => {
        const realDatasetIndex = datasetIndices?.[dsIdx] ?? dsIdx
        const axis = ds.yAxisID === 'y1' && yAxis1 ? yAxis1 : yAxis
        const rawValue = ds.data[i]
        if (rawValue === undefined || !Number.isFinite(rawValue))
          return

        const value = rawValue
        const slot = slots[dsIdx]!
        const totals = value >= 0 ? positive : negative
        const baseValue = totals[slot] ?? 0
        const topValue = baseValue + value

        const yBase = this.scaleY(plot, axis, baseValue)
        const yTop = this.scaleY(plot, axis, topValue)
        const x = cx + slot * barWidth
        const y = Math.min(yBase, yTop)
        const h = Math.abs(yTop - yBase)

        const color = Array.isArray(ds.backgroundColor)
          ? ds.backgroundColor[i] ?? paletteColor(realDatasetIndex)
          : (typeof ds.backgroundColor === 'string' ? ds.backgroundColor : paletteColor(realDatasetIndex))
        this.ctx.fillStyle = color
        const width = Math.max(1, barWidth - 2)
        const left = x + (barWidth - width) / 2
        this.ctx.fillRect(left, y, width, h)

        if (ds.borderWidth && ds.borderColor && typeof ds.borderColor === 'string') {
          this.ctx.lineWidth = ds.borderWidth
          this.ctx.strokeStyle = ds.borderColor
          this.ctx.strokeRect(left, y, width, h)
        }

        totals[slot] = topValue

        this.hitItems.push({
          datasetIndex: realDatasetIndex,
          dataIndex: i,
          x: x + barWidth / 2,
          y,
          label: labels[i] ?? String(i),
          value,
        })
      })
    }
  }

  // ---------- radial (pie/doughnut) ---------- //

  private renderRadial(width: number, height: number): void {
    const datasets = this.data.datasets
    if (datasets.length === 0)
      return

    const ds = datasets[0]
    if (!ds)
      return

    const labels = this.data.labels ?? []

    const legend = this.layoutLegend(width, height)
    let plotW = width
    let plotH = height
    let offsetX = 0
    let offsetY = 0

    if (legend.position === 'right') {
      plotW = width - legend.w
    }
    else if (legend.position === 'left') {
      plotW = width - legend.w
      offsetX = legend.w
    }
    else if (legend.position === 'top') {
      plotH = height - legend.h
      offsetY = legend.h
    }
    else if (legend.position === 'bottom') {
      plotH = height - legend.h
    }

    this.drawLegend(legend, datasets.map((d, i): ChartDataset => ({
      ...d,
      label: labels[i] ?? d.label,
    })), labels)

    const cx = offsetX + plotW / 2
    const cy = offsetY + plotH / 2
    const radius = Math.min(plotW, plotH) / 2 - 8
    if (!Number.isFinite(radius) || radius <= 0)
      return

    const cutoutRaw = this.options.cutout
    const defaultCutout = this.type === 'doughnut' ? 0.6 : 0
    const parsedCutout = typeof cutoutRaw === 'string' && cutoutRaw.endsWith('%')
      ? Number.parseFloat(cutoutRaw) / 100
      : defaultCutout
    const cutoutPct = Number.isFinite(parsedCutout) ? Math.min(0.99, Math.max(0, parsedCutout)) : defaultCutout
    const inner = radius * cutoutPct

    // Layout each slice via d3-shape's `pie()` generator (from
    // `@ts-charts/shape`). The generator handles ordering, value
    // normalisation, and the start/end angle math we used to inline.
    // We then render with `arc()` against the canvas context so the
    // existing canvas-only API stays unchanged from the caller's POV.
    const pieLayout = (d3Pie())
      .value((d: number) => Number.isFinite(d) && d > 0 ? d : 0)
      // d3's arc() puts angle 0 at 12 o'clock already. The -PI/2 offset kept
      // from the old canvas `ctx.arc` code (where 0 is 3 o'clock) started every
      // pie at 9 o'clock instead.
      .startAngle(0)
      .endAngle(Math.PI * 2)
      .sort(null)
    const slices = pieLayout(ds.data) as Array<{ startAngle: number, endAngle: number, value: number, index: number }>

    const slicePath = (d3Arc())
      .innerRadius(inner)
      .outerRadius(radius)

    this.ctx.save()
    this.ctx.translate(cx, cy)

    for (const s of slices) {
      const i = s.index
      const value = ds.data[i] ?? 0
      const color = Array.isArray(ds.backgroundColor)
        ? ds.backgroundColor[i] ?? paletteColor(i)
        : (typeof ds.backgroundColor === 'string' ? ds.backgroundColor : paletteColor(i))

      this.ctx.beginPath()
      slicePath.context(this.ctx)(s)
      this.ctx.fillStyle = color
      this.ctx.fill()

      const mid = (s.startAngle + s.endAngle) / 2 - Math.PI / 2
      const hitR = (radius + inner) / 2
      this.hitItems.push({
        datasetIndex: 0,
        dataIndex: i,
        x: cx + Math.cos(mid) * hitR,
        y: cy + Math.sin(mid) * hitR,
        label: labels[i] ?? String(i),
        value,
      })
    }

    this.ctx.restore()
    // Reset the path's bound context so the generator instance doesn't
    // hold a reference to a destroyed canvas across re-renders.
    slicePath.context(null)
  }

  // ---------- legend ---------- //

  private layoutLegend(width: number, _height: number): { w: number, h: number, position: 'top' | 'right' | 'bottom' | 'left' | 'none' } {
    const cfg = this.options.plugins?.legend
    const isRadial = this.type === 'pie' || this.type === 'doughnut'
    const sliceLabels = this.data.labels ?? []
    const hasLegendItems = isRadial
      ? sliceLabels.length > 0
      : this.data.datasets.some(d => d.label)
    if (cfg?.display === false || !hasLegendItems)
      return { w: 0, h: 0, position: 'none' }
    const position = cfg?.position ?? 'top'
    if (position === 'left' || position === 'right')
      return { w: 100, h: 0, position }
    const itemCount = isRadial ? sliceLabels.length : this.data.datasets.length
    return { w: 0, h: Math.max(24, Math.ceil(itemCount / 4) * 18 + 8), position }
  }

  private drawLegend(legend: ReturnType<Chart['layoutLegend']>, datasets: ChartDataset[], labels?: string[]): void {
    if (legend.position === 'none')
      return

    const cfg = this.options.plugins?.legend
    const items = labels && (this.type === 'pie' || this.type === 'doughnut')
      ? labels.map((label, i): { label: string, color: string } => {
          const ds = datasets[0]
          const color = Array.isArray(ds?.backgroundColor)
            ? ds.backgroundColor[i] ?? paletteColor(i)
            : (typeof ds?.backgroundColor === 'string' ? ds.backgroundColor : paletteColor(i))
          return { label, color }
        })
      : datasets.map((ds, i): { label: string, color: string } => ({
          label: ds.label ?? `Dataset ${i + 1}`,
          color: typeof ds.borderColor === 'string'
            ? ds.borderColor
            : Array.isArray(ds.backgroundColor)
              ? (ds.backgroundColor[0] ?? paletteColor(i))
              : (typeof ds.backgroundColor === 'string' ? ds.backgroundColor : paletteColor(i)),
        }))

    if (items.length === 0)
      return

    this.ctx.save()
    this.ctx.font = `${cfg?.labels?.font?.size ?? 12}px system-ui, sans-serif`
    this.ctx.fillStyle = cfg?.labels?.color ?? DEFAULT_TEXT_COLOR
    this.ctx.textBaseline = 'middle'

    const boxW = cfg?.labels?.boxWidth ?? 12
    const padding = cfg?.labels?.padding ?? 8

    if (legend.position === 'top' || legend.position === 'bottom') {
      const y = legend.position === 'top' ? 12 : (this.canvas.clientHeight || 0) - 12
      let x = padding
      this.ctx.textAlign = 'left'

      for (const it of items) {
        this.ctx.fillStyle = it.color
        this.ctx.fillRect(x, y - boxW / 2, boxW, boxW)
        x += boxW + 4
        this.ctx.fillStyle = cfg?.labels?.color ?? DEFAULT_TEXT_COLOR
        this.ctx.fillText(it.label, x, y)
        x += this.ctx.measureText(it.label).width + padding * 2
      }
    }
    else {
      const x = legend.position === 'right' ? (this.canvas.clientWidth || 0) - 110 : 8
      let y = padding + 6

      for (const it of items) {
        this.ctx.fillStyle = it.color
        this.ctx.fillRect(x, y - boxW / 2, boxW, boxW)
        this.ctx.fillStyle = cfg?.labels?.color ?? DEFAULT_TEXT_COLOR
        this.ctx.textAlign = 'left'
        this.ctx.fillText(it.label, x + boxW + 4, y)
        y += 18
      }
    }

    this.ctx.restore()
  }

  // ---------- tooltip ---------- //

  private drawCrosshair(plot: Box): void {
    const point = this.hitItems.find(item => item.dataIndex === this.activeIndex)
    if (!point)
      return

    this.ctx.save()
    this.ctx.setLineDash([4, 3])
    this.ctx.strokeStyle = 'rgba(128, 141, 160, 0.55)'
    this.ctx.lineWidth = 1
    this.ctx.beginPath()
    this.ctx.moveTo(point.x, plot.y)
    this.ctx.lineTo(point.x, plot.y + plot.h)
    this.ctx.stroke()
    this.ctx.restore()
  }

  private setActiveIndex(index: number | null): void {
    if (!this.options.plugins?.tooltip?.crosshair || index === this.activeIndex)
      return

    this.activeIndex = index
    this.render()
  }

  private clearHover(): void {
    this.setActiveIndex(null)
    this.hideTooltip()
  }

  private handleMouseMove(event: MouseEvent): void {
    if (this.hitItems.length === 0)
      return

    const rect = this.canvas.getBoundingClientRect()
    const mx = event.clientX - rect.left
    const my = event.clientY - rect.top
    const plot = this.plot

    if (this.options.plugins?.tooltip?.crosshair && plot
      && (mx < plot.x || mx > plot.x + plot.w || my < plot.y || my > plot.y + plot.h)) {
      this.clearHover()
      return
    }

    const mode = this.options.interaction?.mode ?? this.options.plugins?.tooltip?.mode ?? 'nearest'

    if (mode === 'index') {
      const slots = this.categoryCount()
      const closest = plot && slots && this.type === 'line' && this.options.plugins?.tooltip?.crosshair
        ? this.hitItems.filter(point => point.dataIndex === Math.round((mx - plot.x) / plot.w * (slots - 1)))
        : this.findClosestByIndex(mx)
      if (closest?.length)
        this.showTooltip(event.clientX, event.clientY, closest)
      else this.clearHover()
      return
    }

    let nearest: HitItem | null = null
    let bestDist = Number.POSITIVE_INFINITY

    for (const h of this.hitItems) {
      const dx = h.x - mx
      const dy = h.y - my
      const dist = dx * dx + dy * dy

      if (dist < bestDist) {
        bestDist = dist
        nearest = h
      }
    }

    if (nearest && bestDist < 60 * 60)
      this.showTooltip(event.clientX, event.clientY, [nearest])
    else this.clearHover()
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      this.clearHover()
      return
    }

    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')
      return

    const indices = [...new Set(this.hitItems.map(point => point.dataIndex))].sort((a, b) => a - b)
    if (!indices.length)
      return

    event.preventDefault()
    const active = this.activeIndex === null ? -1 : indices.indexOf(this.activeIndex)
    const index = active === -1
      ? event.key === 'ArrowRight' ? indices[0] : indices[indices.length - 1]
      : indices[Math.max(0, Math.min(indices.length - 1, active + (event.key === 'ArrowRight' ? 1 : -1)))]
    const items = this.hitItems.filter(point => point.dataIndex === index)
    const point = items[0]
    if (!point)
      return

    const rect = this.canvas.getBoundingClientRect()
    this.showTooltip(rect.left + point.x, rect.top + point.y, items, true)
  }

  private findClosestByIndex(mx: number): HitItem[] | null {
    let bestIndex = -1
    let bestDist = Number.POSITIVE_INFINITY

    for (const h of this.hitItems) {
      const dist = Math.abs(h.x - mx)

      if (dist < bestDist) {
        bestDist = dist
        bestIndex = h.dataIndex
      }
    }

    if (bestIndex < 0)
      return null

    return this.hitItems.filter(h => h.dataIndex === bestIndex)
  }

  private showTooltip(clientX: number, clientY: number, items: HitItem[], keyboard = false): void {
    this.setActiveIndex(items[0]?.dataIndex ?? null)
    const config = this.options.plugins?.tooltip

    if (!this.tooltipEl) {
      this.tooltipEl = document.createElement('div')
      this.tooltipEl.setAttribute('role', 'tooltip')
      Object.assign(this.tooltipEl.style, {
        position: 'fixed',
        pointerEvents: 'none',
        background: config?.backgroundColor ?? DEFAULT_BG,
        color: config?.bodyColor ?? '#fff',
        padding: config?.padding === undefined ? '6px 10px' : `${config.padding}px`,
        border: config?.borderWidth ? `${config.borderWidth}px solid ${config.borderColor ?? 'currentColor'}` : '',
        borderRadius: config?.crosshair ? '10px' : '6px',
        boxShadow: config?.crosshair ? '0 5px 18px rgba(15, 23, 42, .13)' : '',
        font: '12px system-ui, sans-serif',
        zIndex: '9999',
        whiteSpace: 'pre-line',
        overflowWrap: 'anywhere',
        boxSizing: 'border-box',
        maxWidth: 'calc(100vw - 16px)',
      })
      document.body.appendChild(this.tooltipEl)
    }

    const cb = config?.callbacks
    const rows: { text: string, color: string }[] = []
    items.forEach((it) => {
      const ds = this.data.datasets[it.datasetIndex]
      if (!ds) return

      const ctx: TooltipCallbackContext = {
        dataset: ds,
        datasetIndex: it.datasetIndex,
        dataIndex: it.dataIndex,
        parsed: { y: it.value },
        raw: it.value,
        label: it.label,
        formattedValue: formatTick(it.value),
      }
      const labelOut = cb?.label ? cb.label(ctx) : `${ds.label ?? ''}: ${formatTick(it.value)}`
      const text = Array.isArray(labelOut) ? labelOut.join('\n') : labelOut
      rows.push({ text, color: typeof ds.borderColor === 'string' ? ds.borderColor : paletteColor(it.datasetIndex) })
    })

    const titleOut = cb?.title
      ? cb.title(items.flatMap((it) => {
          const ds = this.data.datasets[it.datasetIndex]
          if (!ds) return []

          return [{
            dataset: ds,
            datasetIndex: it.datasetIndex,
            dataIndex: it.dataIndex,
            parsed: { y: it.value },
            raw: it.value,
            label: it.label,
            formattedValue: formatTick(it.value),
          }]
        }))
      : items[0]?.label
    const titleText = Array.isArray(titleOut) ? titleOut.join('\n') : titleOut

    this.tooltipEl.setAttribute('aria-live', keyboard ? 'polite' : 'off')
    this.tooltipEl.textContent = ''

    if (titleText) {
      const t = document.createElement('strong')
      t.textContent = titleText
      t.style.color = config?.titleColor ?? ''
      this.tooltipEl.appendChild(t)
      this.tooltipEl.appendChild(document.createElement('br'))
    }

    if (config?.crosshair) {
      for (const row of rows) {
        const item = document.createElement('div')
        const marker = document.createElement('span')
        Object.assign(item.style, { display: 'flex', alignItems: 'center', gap: '6px', marginTop: '4px' })
        Object.assign(marker.style, { backgroundColor: row.color, width: '8px', height: '8px', borderRadius: '50%', flexShrink: '0' })
        item.append(marker, document.createTextNode(row.text))
        this.tooltipEl.appendChild(item)
      }
    }
    else {
      this.tooltipEl.appendChild(document.createTextNode(rows.map(row => row.text).join('\n')))
    }

    this.tooltipEl.style.display = 'block'
    const { offsetWidth, offsetHeight } = this.tooltipEl
    const left = clientX + 12 + offsetWidth <= window.innerWidth ? clientX + 12 : clientX - offsetWidth - 12
    const top = clientY + 12 + offsetHeight <= window.innerHeight ? clientY + 12 : clientY - offsetHeight - 12
    this.tooltipEl.style.left = `${Math.max(8, left)}px`
    this.tooltipEl.style.top = `${Math.max(8, top)}px`
  }

  private hideTooltip(): void {
    if (this.tooltipEl)
      this.tooltipEl.style.display = 'none'
  }
}

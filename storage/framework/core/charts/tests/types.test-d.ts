import type {
  CanvasContext,
  ChartConfig,
  ChartOptions,
  ChartPadding,
  ChartType,
  InteractionMode,
  LegendAlign,
  LegendPosition,
  NiceTicksResult,
  PaletteColor,
  ScalePosition,
} from '../src/index'
import { DEFAULT_PALETTE, niceTicks, paletteColor } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

const _color = paletteColor(0)
type _PaletteReturn = Expect<Equal<typeof _color, PaletteColor>>
type _PaletteMatchesDefault = Expect<Equal<PaletteColor, (typeof DEFAULT_PALETTE)[number]>>

const _ticks = niceTicks(0, 100)
type _TicksReturn = Expect<Equal<typeof _ticks, NiceTicksResult>>
const _firstTick: number = _ticks[0]
type _FirstTickDefined = Expect<Equal<typeof _firstTick, number>>

const _scalePos: ScalePosition = 'left'
const _legendPos: LegendPosition = 'bottom'
const _legendAlign: LegendAlign = 'center'
const _mode: InteractionMode = 'nearest'
const _padding: ChartPadding = { top: 8, right: 12 }

const _options: ChartOptions = {
  responsive: true,
  interaction: { mode: _mode, intersect: false },
  scales: { y: { position: _scalePos, beginAtZero: true } },
  plugins: {
    legend: { position: _legendPos, align: _legendAlign },
    tooltip: { mode: _mode, crosshair: true },
  },
  layout: { padding: _padding },
}

const _config: ChartConfig = {
  type: 'line',
  data: { labels: ['A', 'B'], datasets: [{ label: 'Demo', data: [1, 2] }] },
  options: _options,
}

declare const _ctx: CanvasContext

export function checkChartRejections(): void {
  // @ts-expect-error invalid ChartType literal
  const _badType: ChartType = 'scatter'
  // @ts-expect-error invalid ScalePosition literal
  const _badScalePos: ScalePosition = 'center'
  // @ts-expect-error invalid LegendPosition literal
  const _badLegendPos: LegendPosition = 'middle'
  // @ts-expect-error invalid LegendAlign literal
  const _badAlign: LegendAlign = 'justify'
  // @ts-expect-error invalid InteractionMode literal
  const _badMode: InteractionMode = 'hover'
  // @ts-expect-error arbitrary hex is not in DEFAULT_PALETTE
  const _badPalette: PaletteColor = '#000000'
  // @ts-expect-error niceTicks always returns at least one tick
  const _emptyTicks: NiceTicksResult = []
  void [_badType, _badScalePos, _badLegendPos, _badAlign, _badMode, _badPalette, _emptyTicks]
}

void [_config, _ctx]

type _Checks = [
  _PaletteReturn,
  _PaletteMatchesDefault,
  _TicksReturn,
  _FirstTickDefined,
]

export type { _Checks }

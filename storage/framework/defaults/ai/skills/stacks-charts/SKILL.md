---
name: stacks-charts
description: Use for native dashboard charts, scales, tooltips, and canvas lifecycle. Covers @stacksjs/charts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Native charts

Import Chart from @stacksjs/charts. The package supplies a canvas renderer over
ts-charts primitives with a compatibility-shaped configuration. It is not a
promise of complete Chart.js plugin, animation or chart-type parity.

## Lifecycle and supported behavior

```ts
import { Chart, paletteColor, withAlpha } from '@stacksjs/charts'

const chart = new Chart(canvasEl, {
  type: 'line',
  data: {
    labels: ['Mon', 'Tue', 'Wed'],
    datasets: [{
      label: 'Revenue',
      data: [120, 190, 240],
      borderColor: paletteColor(0),
      backgroundColor: withAlpha(paletteColor(0), 0.15),
    }],
  },
  options: { responsive: true },
})

// Later on reactive updates or teardown:
chart.update()
chart.destroy()
```

Mount a chart once its canvas is available; update data/options and call `update()`,
then `destroy()` when the view unmounts. Use stx refs (`useRef`) and lifecycle
helpers (`onMount`/`onDestroy`) rather than global DOM lookups in a template.

Line, bar, pie and doughnut have native rendering paths. Radar currently falls
back to a line layout. `Chart.register` and `registerables` are compatibility
shims, not a third-party Chart.js plugin registry. Scales, legend, colors, ticks
(`niceTicks`, `formatTick`) and tooltip callbacks have native helpers.

## Gotchas

- Never resize the canvas directly outside the renderer's DPR sizing contract; compounding `devicePixelRatio` scales blurs or overflows the chart.
- Always call `chart.destroy()` in `onDestroy` to release resize observers and event listeners.
- Do not promise third-party Chart.js plugins or advanced animations without verifying the option in `core/charts/src/chart.ts`.
- Pair every canvas chart with accessible summary text or tabular fallback data.
- Source: `core/charts/src/{chart,types,colors,ticks,sizing}.ts`. Tests: `scales.test.ts`, `ticks.test.ts`, `sizing.test.ts`.

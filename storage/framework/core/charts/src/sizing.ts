import type { ChartOptions } from './types'

export interface CanvasSize {
  height: number
  width: number
}

export function resolveCanvasCssSize(
  canvas: CanvasSize,
  container: CanvasSize | undefined,
  options: Pick<ChartOptions, 'maintainAspectRatio' | 'responsive'>,
): CanvasSize {
  const safeCanvas: CanvasSize = {
    width: Number.isFinite(canvas.width) && canvas.width > 0 ? canvas.width : 0,
    height: Number.isFinite(canvas.height) && canvas.height > 0 ? canvas.height : 0,
  }
  if (options.responsive === false || !container || !Number.isFinite(container.width) || container.width <= 0)
    return safeCanvas

  const width = container.width
  if (options.maintainAspectRatio === false && Number.isFinite(container.height) && container.height > 0)
    return { width, height: container.height }

  const aspectRatio = safeCanvas.width > 0 && safeCanvas.height > 0 ? safeCanvas.width / safeCanvas.height : 2
  return { width, height: width / aspectRatio }
}

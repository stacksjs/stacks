/**
 * When a page says it is loading, and what it shows meanwhile.
 *
 * Before a first answer a page draws the shape of what it is waiting for: a
 * table's header and rows, a list's rows, a record's fields, a form's inputs,
 * a grid's cards, a chart's bars (`resources/components/Dashboard/Skeleton/`).
 * The shape takes its place at once, so nothing moves when the answer comes.
 * It draws no word, count or name, since none is known yet, and never an
 * empty state it does not know to be true.
 *
 * Not seen at once. Most dashboard requests answer in a few tens of
 * milliseconds, and a shape drawn for that long is a flicker: something
 * appears, means nothing, and is gone. A skeleton stays invisible this long
 * (`[data-dashboard-skeleton]` in `styles/dashboard-theme.css`), and a page
 * that says it is loading in words waits as long (`dashboardLoaderTimer`).
 *
 * Asked again, a page keeps the content it already has, dimmed
 * (`dashboardReloadingClass`), rather than going back to a skeleton.
 */
export const DASHBOARD_LOADER_DELAY = 250

/**
 * Start waiting on a request. `slow` is set once it has taken long enough to
 * say so, and the function this returns ends the wait: call it when the
 * answer (or the failure) comes.
 *
 *   const settle = dashboardLoaderTimer(slow)
 *   try { ... } finally { settle() }
 */
export function dashboardLoaderTimer(slow: { set: (value: boolean) => void }, delay: number = DASHBOARD_LOADER_DELAY): () => void {
  const timer = setTimeout(() => slow.set(true), delay)
  return () => {
    clearTimeout(timer)
    slow.set(false)
  }
}

/** The classes of content that stays on screen while it is asked for again. */
export function dashboardReloadingClass(loading: boolean, base: string = ''): string {
  const classes = loading ? 'opacity-50 pointer-events-none motion-safe:transition-opacity duration-150' : 'motion-safe:transition-opacity duration-150'
  return base ? `${base} ${classes}` : classes
}

/**
 * `0 .. count - 1`: the rows, columns or cards a skeleton draws. A count that
 * is not a whole number above zero draws none, and a large one stops at `max`,
 * so a bad prop cannot fill a page with bars.
 */
export function skeletonRange(count: unknown, max: number = 24): number[] {
  const whole = Math.floor(Number(count))
  if (!Number.isFinite(whole) || whole <= 0)
    return []

  return Array.from({ length: Math.min(whole, max) }, (_, index) => index)
}

const SKELETON_SIZES = [72, 48, 60, 84, 40, 66, 54, 88, 36]

/**
 * How long one bar of a skeleton is, as a share of its cell: a width in a row,
 * a height in a chart. Bars of one length read as a pattern rather than as
 * text, so they vary, but the same bar is the same length on every render and
 * does not jump while the page updates around it.
 */
export function skeletonSize(row: number, column: number = 0): string {
  const length = SKELETON_SIZES.length
  const index = (((row * 4 + column * 7) % length) + length) % length
  return `${SKELETON_SIZES[index]}%`
}

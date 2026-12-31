/**
 * Pure runner-pressure detector (stacksjs/stacks#1850).
 *
 * Given a time-series of per-org runner samples + the dashboard's
 * memory of which orgs are currently "alerting", return the
 * actions to take: fire a fresh alert, clear an existing one, or do
 * nothing.
 *
 * **Hysteresis** matters here. Once an org has been alerted on
 * (queue > threshold sustained for one window), we DON'T re-fire
 * just because the queue spikes a second time within the same hour.
 * The org has to first *clear* — drop below threshold for a full
 * window — before another fire becomes possible. This is the
 * difference between "useful CI pressure paging" and "every dashboard
 * load spams Slack".
 *
 * Pure for the same reason as `failure-detector.ts`: easy to unit-
 * test the hysteresis transitions, the persistence + fan-out live
 * in defaults.
 */

/** One time-series row per org per snapshot refresh. */
export interface RunnerSample {
  org: string
  running: number
  queued: number
  cap: number
  /** ISO timestamp the sample was taken. Driven by the caller — we
   *  don't `Date.now()` in this module so tests can drive the clock. */
  sampledAt: string
}

/** Dashboard's last-known per-org alert state. */
export interface RunnerAlertState {
  org: string
  alerting: boolean
  /** ISO timestamp when this org most recently transitioned to
   *  alerting. Null if it has never alerted. */
  lastAlertedAt: string | null
  /** ISO timestamp when this org most recently transitioned from
   *  alerting → cleared. Null if it has never cleared (e.g. has
   *  never been in an alerting state to begin with). */
  lastClearedAt: string | null
}

/** Action the caller should take for one org. */
export interface PressureAction {
  org: string
  /**
   * - `fire`: org just crossed sustained-pressure threshold for one
   *   full window AND wasn't already alerting. Caller should
   *   notify + set `alerting = true`.
   * - `clear`: org has been below threshold for one full window AND
   *   was previously alerting. Caller should set `alerting = false`
   *   (no notification — clearing alone is silent; users only want
   *   the inbound page, not the "everything is fine again" email).
   * - `none` is not returned; the detector simply omits orgs in
   *   no-change states.
   */
  action: 'fire' | 'clear'
  /** Latest sample (so the fan-out template can show "12 queued of
   *  20 cap"). */
  current: RunnerSample
  /**
   * How long the threshold has been sustained, in milliseconds.
   * Computed from the oldest sample in the window. Reported in the
   * notification body ("queued > 8 for 12m").
   */
  sustainedMs: number
}

export interface DetectOptions {
  /** Queue depth at or above this counts as pressure. */
  queuedThreshold: number
  /** Duration the threshold must hold (in either direction) before
   *  the detector transitions. */
  windowMinutes: number
  /** Reference clock — defaults to `Date.now()`. Tests pass it in. */
  now?: number
  /**
   * Expected polling interval in milliseconds. When omitted, the detector
   * infers the cadence from the median spacing between consecutive samples.
   */
  pollIntervalMs?: number
}

interface ParsedSample {
  sample: RunnerSample
  t: number
}

function medianConsecutiveInterval(sorted: ParsedSample[]): number {
  if (sorted.length < 2)
    return 0

  const deltas: number[] = []

  for (let i = 1; i < sorted.length; i++) {
    const delta = sorted[i]!.t - sorted[i - 1]!.t
    if (delta > 0)
      deltas.push(delta)
  }

  if (deltas.length === 0)
    return 0

  deltas.sort((a, b) => a - b)
  const mid = Math.floor(deltas.length / 2)
  return deltas.length % 2 === 1
    ? deltas[mid]!
    : Math.round((deltas[mid - 1]! + deltas[mid]!) / 2)
}

/**
 * Compute the per-org actions.
 *
 * Algorithm:
 *
 *   1. Bucket valid samples by org (keeping pre-cutoff history so we can
 *      anchor the window boundary on polling cadences > 1s).
 *   2. For each org, find the samples within `[now - windowMs, now]`
 *      (`inWindow`). If the oldest in-window sample falls strictly after
 *      `cutoffMs` and there is a contiguous boundary sample immediately
 *      preceding `cutoffMs`, include that anchor sample so discrete polling
 *      intervals (5s, 15s, 30s, …) properly span the full window.
 *   3. Skip orgs with no in-window samples or insufficient sustained history.
 *   4. If the org is currently `alerting`:
 *      - If every evaluated sample is < threshold → emit `clear` action.
 *   5. If the org is NOT alerting:
 *      - If every evaluated sample is >= threshold → emit `fire` action.
 *
 * Conditions that DON'T trigger anything:
 *
 *   - Mixed window (some above, some below threshold) → still
 *     converging; wait for the next refresh.
 *   - Sticky alerting with sustained pressure → already alerting,
 *     no new action needed.
 *   - Sticky clear with sustained calm → no action needed.
 */
export function detectRunnerPressure(
  samples: RunnerSample[],
  alertStates: Map<string, RunnerAlertState>,
  options: DetectOptions,
): PressureAction[] {
  const now = options.now ?? Date.now()
  const windowMs = options.windowMinutes * 60_000
  if (!Number.isFinite(now) || !Number.isFinite(options.queuedThreshold) || !Number.isFinite(windowMs) || windowMs <= 0)
    return []

  const cutoffMs = now - windowMs

  // Bucket all valid non-future samples by org so boundary samples taken
  // immediately before `cutoffMs` remain available for polling intervals > 1s.
  const byOrg = new Map<string, ParsedSample[]>()

  for (const s of samples) {
    const t = Date.parse(s.sampledAt)
    if (Number.isNaN(t) || t > now)
      continue

    const list = byOrg.get(s.org) ?? []
    list.push({ sample: s, t })
    byOrg.set(s.org, list)
  }

  const actions: PressureAction[] = []

  for (const [org, allOrgSamples] of byOrg.entries()) {
    if (allOrgSamples.length === 0)
      continue

    // Sort by sampledAt ascending so [0] is oldest, [last] is newest.
    allOrgSamples.sort((a, b) => a.t - b.t)

    const inWindow: ParsedSample[] = []
    let prior: ParsedSample | null = null

    for (const item of allOrgSamples) {
      if (item.t < cutoffMs)
        prior = item
      else
        inWindow.push(item)
    }

    if (inWindow.length === 0)
      continue

    const observedCadenceMs = options.pollIntervalMs && options.pollIntervalMs > 0
      ? options.pollIntervalMs
      : medianConsecutiveInterval(inWindow)

    // When polling every P seconds (P > 1s), `cutoffMs` almost always falls
    // strictly between two polls (`prior.t < cutoffMs < inWindow[0].t`).
    // Include the immediately preceding boundary sample if it is contiguous
    // with the series (not separated by a multi-interval outage gap).
    let evaluated = inWindow

    if (prior && inWindow[0]!.t > cutoffMs) {
      const boundaryGap = inWindow[0]!.t - prior.t
      const maxBridgeGap = observedCadenceMs > 0
        ? Math.min(windowMs, Math.max(observedCadenceMs * 2, 2000))
        : windowMs
      if (boundaryGap <= maxBridgeGap)
        evaluated = [prior, ...inWindow]
    }

    if (evaluated.length < 2)
      continue

    const oldestMs = evaluated[0]!.t
    const newestMs = evaluated[evaluated.length - 1]!.t
    const sustainedMs = newestMs - oldestMs

    const cadenceMs = options.pollIntervalMs && options.pollIntervalMs > 0
      ? options.pollIntervalMs
      : medianConsecutiveInterval(evaluated)

    // Apply the boundary continuity rule inside the window too.
    const maxGap = Math.max(cadenceMs * 2, 2000)
    if (evaluated.some((item, i) => i > 0 && item.t - evaluated[i - 1]!.t > maxGap))
      continue

    // A full window is proven if either:
    //  1. The evaluated samples directly span at least `windowMs` (with a 1s
    //     boundary rounding tolerance), OR
    //  2. The caller supplied discrete periodic samples clipped to
    //     `[cutoffMs, now]` at cadence `P < windowMs` where both the leading
    //     and trailing partial intervals are strictly shorter than one polling
    //     interval (`oldestMs - cutoffMs < P` and `now - newestMs < P`).
    const spansWindowDirectly = sustainedMs >= windowMs - 1000
    const coversDiscretePollingWindow = cadenceMs > 0
      && cadenceMs < windowMs
      && (oldestMs - cutoffMs) < cadenceMs
      && (now - newestMs) < cadenceMs

    if (!spansWindowDirectly && !coversDiscretePollingWindow)
      continue

    const allAboveOrEqual = evaluated.every(s => s.sample.queued >= options.queuedThreshold)
    const allBelow = evaluated.every(s => s.sample.queued < options.queuedThreshold)
    const state = alertStates.get(org)
    const isAlerting = state?.alerting ?? false
    const current = evaluated[evaluated.length - 1]!.sample

    if (isAlerting) {
      if (allBelow) {
        actions.push({ org, action: 'clear', current, sustainedMs })
      }
      // Otherwise (still elevated, or mixed) stay alerting; no action.
    }
    else {
      if (allAboveOrEqual) {
        actions.push({ org, action: 'fire', current, sustainedMs })
      }
      // Otherwise (still calm, or mixed) stay cleared; no action.
    }
  }

  return actions
}

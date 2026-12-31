/**
 * Marketplace discovery ranking and dish-level sentiment aggregation.
 *
 * Pure, deterministic scoring functions so search results, recommendation
 * rails, and per-dish approval badges behave identically across web, mobile,
 * and API surfaces.
 */

export interface BayesianRatingOptions {
  /** Prior mean rating (e.g. 4.2 stars) used to pull low-count listings toward the market average. */
  priorMean?: number
  /** Equivalent number of prior ratings (higher values demand more reviews before rising). */
  priorWeight?: number
}

export interface DiscoveryRankingCandidate {
  ratingAverage: number
  ratingCount: number
  verifiedRatingCount?: number
  distanceMeters: number | null
  estimatedMinutes?: number | null
  openState: 'open' | 'closed' | 'unknown'
  isPartner: boolean
  ordersPaused?: boolean
  hasActivePromo?: boolean
  previousOrderCount?: number
  followedTasterCount?: number
  /** Whether the listing earned the configurable "Recommended by locals" trust seal. */
  localsRecommended?: boolean
  /** 0..1 score expressing how closely the listing matches the viewer's saved cuisine preferences. */
  tasteMatchScore?: number
}

export interface LocalsSealPolicy {
  /** Minimum 5-star reviews required to earn the seal directly (default 3). */
  minFiveStarReviews?: number
  /** Alternative high-average threshold (default 4.6). */
  minRatingAverage?: number
  /** Minimum total reviews required alongside minRatingAverage (default 5). */
  minRatingCount?: number
  /** When true, only verified/local 5-star reviews count toward minFiveStarReviews. */
  requireVerifiedOrLocal?: boolean
}

export interface LocalsSealInput {
  fiveStarReviews: number
  verifiedFiveStarReviews?: number
  ratingAverage: number
  ratingCount: number
}

export interface LocalsSealResult {
  qualified: boolean
  qualifyingFiveStarCount: number
  reason: 'five_star_volume' | 'high_rating_average' | 'not_yet'
}

/**
 * Evaluate whether a listing qualifies for the "Recommended by locals" trust seal.
 */
export function evaluateLocalsSeal(
  input: LocalsSealInput,
  policy: LocalsSealPolicy = {},
): LocalsSealResult {
  const minFiveStars = Math.max(1, Math.trunc(policy.minFiveStarReviews ?? 3))
  const minAvg = Math.max(1, Math.min(5, Number(policy.minRatingAverage ?? 4.6)))
  const minCount = Math.max(1, Math.trunc(policy.minRatingCount ?? 5))
  const count = policy.requireVerifiedOrLocal
    ? Math.max(0, Math.trunc(input.verifiedFiveStarReviews ?? 0))
    : Math.max(0, Math.trunc(input.fiveStarReviews ?? 0))

  if (count >= minFiveStars)
    return { qualified: true, qualifyingFiveStarCount: count, reason: 'five_star_volume' }

  if (!policy.requireVerifiedOrLocal && Number(input.ratingAverage ?? 0) >= minAvg && Math.trunc(input.ratingCount ?? 0) >= minCount)
    return { qualified: true, qualifyingFiveStarCount: count, reason: 'high_rating_average' }

  return { qualified: false, qualifyingFiveStarCount: count, reason: 'not_yet' }
}

export interface DiscoveryRankingWeights {
  priorMean?: number
  priorWeight?: number
  /** Distance in metres at which the proximity score drops to half. Default 2500m. */
  distanceHalfLifeMeters?: number
  /** Target ETA in minutes before ETA starts penalizing the score. Default 35 min. */
  targetEtaMinutes?: number
}

export interface DishRatingInput {
  productId: number
  thumbsUp: number
  thumbsDown: number
  orderCount?: number
  reorderCount?: number
}

export interface DishSentimentSummary {
  productId: number
  thumbsUp: number
  thumbsDown: number
  totalRatings: number
  /** Percentage of thumbs-up votes (0..100), or null when below minimumRatings. */
  approvalPercent: number | null
  orderCount: number
  reorderCount: number
  badge: 'crowd_favorite' | 'most_ordered' | 'most_reordered' | null
}

/**
 * Bayesian-smoothed star rating so a single 5.0 review does not outrank
 * 200 reviews averaging 4.9.
 */
export function bayesianRating(
  average: number,
  count: number,
  opts: BayesianRatingOptions = {},
): number {
  const priorMean = opts.priorMean ?? 4.2
  const priorWeight = opts.priorWeight ?? 10
  const safeCount = Math.max(0, Number.isFinite(count) ? count : 0)
  const safeAverage = Math.max(0, Math.min(5, Number.isFinite(average) ? average : 0))
  if (safeCount === 0)
    return 0

  return (priorWeight * priorMean + safeCount * safeAverage) / (priorWeight + safeCount)
}

/**
 * Multi-signal local discovery relevance score (higher is better).
 * Combines Bayesian rating confidence, verified-review trust boost, proximity,
 * open status, orderability, delivery ETA, promos, and repeat-order affinity.
 */
export function scoreDiscoveryCandidate(
  candidate: DiscoveryRankingCandidate,
  weights: DiscoveryRankingWeights = {},
): number {
  const smoothed = candidate.ratingCount > 0
    ? bayesianRating(candidate.ratingAverage, candidate.ratingCount, {
        priorMean: weights.priorMean,
        priorWeight: weights.priorWeight,
      })
    : 3.6

  const ratingScore = (smoothed / 5) * 35

  // Verified order/QR reviews earn a trust boost over unverified ratings.
  const verifiedRatio = candidate.ratingCount > 0 && candidate.verifiedRatingCount != null
    ? Math.max(0, Math.min(1, candidate.verifiedRatingCount / candidate.ratingCount))
    : 0
  const verifiedBoost = verifiedRatio * 6

  // Exponential-like proximity decay: closer places win cleanly without drowning out great nearby ones.
  const halfLife = Math.max(250, weights.distanceHalfLifeMeters ?? 2500)
  const proximityScore = candidate.distanceMeters == null
    ? 12
    : 28 / (1 + Math.max(0, candidate.distanceMeters) / halfLife)

  // Open status dominates real-time intent: closed places sink below open ones.
  const openScore = candidate.openState === 'open'
    ? 18
    : candidate.openState === 'unknown'
      ? 6
      : -18

  // Orderable active partners surface above directory-only listings when intent is transactional.
  const partnerScore = candidate.isPartner && !candidate.ordersPaused ? 8 : 0

  // ETA penalty when a kitchen is backed up or far away.
  const targetEta = weights.targetEtaMinutes ?? 35
  const etaPenalty = candidate.estimatedMinutes != null && candidate.estimatedMinutes > targetEta
    ? Math.min(12, (candidate.estimatedMinutes - targetEta) * 0.35)
    : 0

  const promoBoost = candidate.hasActivePromo ? 3 : 0
  const repeatBoost = Math.min(8, Math.max(0, candidate.previousOrderCount ?? 0) * 2.5)
  const socialBoost = Math.min(9, Math.max(0, candidate.followedTasterCount ?? 0) * 3)
  const localsBoost = candidate.localsRecommended ? 4 : 0
  const tasteBoost = Math.max(0, Math.min(1, Number(candidate.tasteMatchScore ?? 0))) * 5

  return Math.round((ratingScore + verifiedBoost + proximityScore + openScore + partnerScore + promoBoost + repeatBoost + socialBoost + localsBoost + tasteBoost - etaPenalty) * 100) / 100
}

/**
 * Aggregate per-dish thumbs up/down ratings and order velocity into badges
 * suitable for menu rows and top-dish strips.
 */
export function aggregateDishSentiment(
  items: DishRatingInput[],
  opts: { minimumRatings?: number, minimumApprovalPercent?: number } = {},
): Map<number, DishSentimentSummary> {
  const minimumRatings = opts.minimumRatings ?? 3
  const minimumApproval = opts.minimumApprovalPercent ?? 85
  const summaries = new Map<number, DishSentimentSummary>()

  let topOrderedId: number | null = null
  let topOrderedCount = 0
  let topReorderedId: number | null = null
  let topReorderedCount = 0

  for (const item of items) {
    const thumbsUp = Math.max(0, Math.trunc(item.thumbsUp))
    const thumbsDown = Math.max(0, Math.trunc(item.thumbsDown))
    const totalRatings = thumbsUp + thumbsDown
    const orderCount = Math.max(0, Math.trunc(item.orderCount ?? 0))
    const reorderCount = Math.max(0, Math.trunc(item.reorderCount ?? 0))
    const approvalPercent = totalRatings >= minimumRatings
      ? Math.round((thumbsUp / totalRatings) * 100)
      : null

    if (orderCount >= 5 && orderCount > topOrderedCount) {
      topOrderedCount = orderCount
      topOrderedId = item.productId
    }

    if (reorderCount >= 3 && reorderCount > topReorderedCount) {
      topReorderedCount = reorderCount
      topReorderedId = item.productId
    }

    summaries.set(item.productId, {
      productId: item.productId,
      thumbsUp,
      thumbsDown,
      totalRatings,
      approvalPercent,
      orderCount,
      reorderCount,
      badge: approvalPercent !== null && approvalPercent >= minimumApproval ? 'crowd_favorite' : null,
    })
  }

  if (topOrderedId !== null) {
    const entry = summaries.get(topOrderedId)
    if (entry && entry.badge === null)
      entry.badge = 'most_ordered'
  }

  if (topReorderedId !== null) {
    const entry = summaries.get(topReorderedId)
    if (entry && entry.badge === null)
      entry.badge = 'most_reordered'
  }

  return summaries
}

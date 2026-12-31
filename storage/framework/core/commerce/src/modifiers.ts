/**
 * Product modifier groups, option selection rules, and configured cart line helpers.
 *
 * Shared across web storefronts, native Craft apps, and post-order additions so
 * required/optional min/max rules and modifier pricing stay identical everywhere.
 *
 * Pure and runtime-agnostic: safe on server, web storefront, and native Craft.
 */

export interface ModifierOption {
  id: number
  name: string
  priceDeltaCents: number
  isDefault?: boolean
  photo?: string | null
}

export type ModifierGroupLayout = 'visual-grid' | 'checkbox-list' | 'radio-list'

export interface ModifierGroup {
  id: number
  name?: string
  min: number
  max: number
  allowsQuantity?: boolean
  layout?: ModifierGroupLayout
  options: ModifierOption[]
}

export interface PopularModifierPreset {
  rank: number
  orderCount: number
  countLabel: string
  summary: string
  choices: Record<number, number[]>
}

export interface CrossSellGroups<TItem extends CatalogItem = CatalogItem> {
  sides: TItem[]
  desserts: TItem[]
  moreToExplore: TItem[]
}

export interface MenuPhotoRewardEvaluation {
  eligible: boolean
  rewardCents: number
  reason?: 'disabled' | 'already_submitted' | 'not_delivered'
}

export interface CatalogItem {
  id: number
  name: string
  priceCents: number
  photo?: string | null
  photoBlur?: string | null
  groups?: ModifierGroup[]
}

export interface CatalogSection<TItem extends CatalogItem = CatalogItem> {
  items: TItem[]
}

export interface ConfiguredLine {
  productId: number
  name: string
  photo?: string | null
  photoBlur?: string | null
  unitCents: number
  quantity: number
  modifierIds: number[]
  labels: string[]
  notes: string
}

export interface ItemConfiguration<TItem extends CatalogItem = CatalogItem> {
  item: TItem
  quantity: number
  choices: Record<number, number[]>
}

/** Index every item across catalog sections by its numeric id. */
export function indexCatalogItems<TItem extends CatalogItem>(
  catalog: { sections?: Array<CatalogSection<TItem>> } | null | undefined,
): Map<number, TItem> {
  const index = new Map<number, TItem>()

  for (const section of catalog?.sections ?? []) {
    for (const item of section.items)
      index.set(item.id, item)
  }

  return index
}

/** Collect every option marked `isDefault` across an item's modifier groups. */
export function defaultModifierChoices(item: Pick<CatalogItem, 'groups'>): Record<number, number[]> {
  const chosen: Record<number, number[]> = {}
  for (const group of item.groups ?? [])
    chosen[group.id] = group.options.filter(option => option.isDefault).map(option => option.id)
  return chosen
}

/**
 * Apply one option toggle to a modifier group's current selection.
 * Returns null if the toggle violates the group's min/max constraints.
 */
export function toggleModifierChoice(
  group: Pick<ModifierGroup, 'min' | 'max'>,
  chosen: number[],
  optionId: number,
): number[] | null {
  if (chosen.includes(optionId))
    return chosen.length <= group.min ? null : chosen.filter(id => id !== optionId)
  if (group.max === 1)
    return [optionId]

  return chosen.length >= group.max ? null : [...chosen, optionId]
}

export function stepModifierChoice(
  group: { min: number, max: number, allowsQuantity?: boolean },
  chosen: number[],
  optionId: number,
  step: 1 | -1 = 1,
): number[] | null {
  if (!group.allowsQuantity || group.max <= 1)
    return toggleModifierChoice(group, chosen, optionId)

  if (step === -1) {
    const index = chosen.lastIndexOf(optionId)
    return index < 0 ? null : chosen.toSpliced(index, 1)
  }

  return chosen.length < group.max ? [...chosen, optionId] : null
}

/** Return the first required modifier group that has fewer than `min` choices, or null. */
export function firstUnansweredModifierGroup<TGroup extends ModifierGroup>(
  item: { groups?: TGroup[] },
  choices: Record<number, number[]>,
): TGroup | null {
  return (item.groups ?? []).find(group => (choices[group.id] ?? []).length < group.min) ?? null
}

/** Build a display-and-checkout cart line from a catalog item and chosen modifier ids. */
export function buildConfiguredLine(
  item: CatalogItem,
  quantity: number,
  choices: Record<number, number[]>,
  note: string,
): ConfiguredLine {
  const modifierIds: number[] = []
  const labels: string[] = []

  for (const group of item.groups ?? []) {
    for (const optionId of choices[group.id] ?? []) {
      modifierIds.push(optionId)
      const option = group.options.find(candidate => candidate.id === optionId)
      if (option)
        labels.push(option.name)
    }
  }

  return {
    productId: item.id,
    name: item.name,
    photo: item.photo,
    photoBlur: item.photoBlur,
    unitCents: item.priceCents,
    quantity,
    modifierIds,
    labels,
    notes: note,
  }
}

/** Compute a cart line's subtotal in cents against the item's current modifier option deltas. */
export function configuredLineCents(
  item: Pick<CatalogItem, 'groups'> | null | undefined,
  line: Pick<ConfiguredLine, 'unitCents' | 'modifierIds' | 'quantity'>,
): number {
  let cents = line.unitCents

  for (const group of item?.groups ?? []) {
    for (const optionId of line.modifierIds) {
      const option = group.options.find(candidate => candidate.id === optionId)
      if (option)
        cents += option.priceDeltaCents
    }
  }

  return cents * line.quantity
}

/** Compute the live total in cents for an item currently being configured. */
export function configuredSelectionCents(
  config: ItemConfiguration | null | undefined,
): number {
  if (!config)
    return 0

  let cents = config.item.priceCents

  for (const group of config.item.groups ?? []) {
    for (const optionId of config.choices[group.id] ?? []) {
      const option = group.options.find(candidate => candidate.id === optionId)
      if (option)
        cents += option.priceDeltaCents
    }
  }

  return cents * config.quantity
}

/** Parse a user-typed decimal money amount (supports `.` or `,`) into integer cents, or null if invalid. */
export function parseMoneyTextToCents(text: string): number | null {
  const amount = String(text).trim().replace(',', '.')
  if (!/^\d{0,4}(?:\.\d{0,2})?$/.test(amount) || amount === '' || amount === '.')
    return null

  return Math.round(Number(amount) * 100)
}

/**
 * Classify how a modifier group should render in a dish configuration sheet:
 * - `radio-list`: single required choice (e.g. "Salsa Macha Option · Required")
 * - `visual-grid`: multi-select add-ons with thumbnails (e.g. "Choose up to 3" toppings/proteins)
 * - `checkbox-list`: optional toggles or removals (e.g. "No Kale", "GF Cassava Tortilla")
 */
export function classifyModifierGroupLayout(group: Pick<ModifierGroup, 'name' | 'min' | 'max' | 'layout' | 'options'>): ModifierGroupLayout {
  if (group.layout)
    return group.layout
  if (group.min >= 1 && group.max === 1)
    return 'radio-list'

  const opts = group.options ?? []
  const removalLike = opts.length > 0 && opts.every(o => /^(?:no|without|remove|omit|hold)\b/i.test(o.name.trim()))
  if (removalLike)
    return 'checkbox-list'

  const hasVisualPhotos = opts.filter(o => Boolean(o.photo)).length >= Math.min(3, opts.length)
  const hasPricedAddons = opts.some(o => o.priceDeltaCents > 0)
  if (group.max > 1 && opts.length >= 3 && (hasVisualPhotos || hasPricedAddons))
    return 'visual-grid'

  return group.max === 1 ? 'radio-list' : 'checkbox-list'
}

/** Format an order count into a social proof count label such as "50+ people". */
export function formatPopularPresetCount(count: number): string {
  const n = Math.max(0, Math.round(Number(count) || 0))
  if (n >= 100)
    return `${Math.floor(n / 50) * 50}+ people`
  if (n >= 50)
    return '50+ people'
  if (n >= 20)
    return '20+ people'
  if (n >= 10)
    return '10+ people'

  return `${Math.max(1, n)} ${n === 1 ? 'person' : 'people'}`
}

/** Count complete historical selections that are still available on the current menu. */
export function rankPopularModifierPresets(
  item: Pick<CatalogItem, 'groups'>,
  historicalModifierSets: Array<{ modifierIds: number[], count?: number }>,
  maxPresets = 3,
  formatCount: (count: number) => string = formatPopularPresetCount,
): PopularModifierPreset[] {
  const groups = item.groups ?? []
  if (groups.length === 0)
    return []

  const optionById = new Map<number, { group: ModifierGroup, name: string }>()

  for (const group of groups) {
    for (const option of group.options)
      optionById.set(option.id, { group, name: option.name })
  }

  const buckets = new Map<string, { ids: number[], count: number }>()

  for (const entry of historicalModifierSets) {
    if (!entry.modifierIds?.length)
      continue

    const ids = [...entry.modifierIds].sort((a, b) => a - b)
    const totals = new Map<number, number>()
    const valid = ids.every((id, index) => {
      const group = optionById.get(id)?.group
      if (!group || (!group.allowsQuantity && id === ids[index - 1]))
        return false

      const total = (totals.get(group.id) ?? 0) + 1
      totals.set(group.id, total)
      return total <= group.max
    })
    if (!valid || groups.some(group => (totals.get(group.id) ?? 0) < group.min))
      continue

    const key = ids.join(',')
    const add = Math.max(1, Math.round(Number(entry.count ?? 1)))
    const current = buckets.get(key)
    if (current)
      current.count += add
    else
      buckets.set(key, { ids, count: add })
  }

  const ranked = [...buckets.values()]
    .sort((a, b) => b.count - a.count || a.ids.length - b.ids.length)
    .slice(0, Math.max(1, maxPresets))

  return ranked.map((bucket, idx) => {
    const choices: Record<number, number[]> = {}
    for (const group of groups)
      choices[group.id] = []
    const counts = new Map<number, number>()

    for (const id of bucket.ids) {
      const { group } = optionById.get(id)!
      choices[group.id]!.push(id)
      counts.set(id, (counts.get(id) ?? 0) + 1)
    }

    const summary = [...counts].slice(0, 3).map(([id, count]) => {
      const { name } = optionById.get(id)!
      return count > 1 ? `${count}× ${name}` : name
    }).join(', ')

    return {
      rank: idx + 1,
      orderCount: bucket.count,
      countLabel: formatCount(bucket.count),
      summary,
      choices,
    }
  })
}

/** Apply a popular preset onto an item's modifier choices, respecting group defaults for untouched required groups. */
export function applyModifierPreset(
  item: Pick<CatalogItem, 'groups'>,
  preset: Pick<PopularModifierPreset, 'choices'>,
): Record<number, number[]> {
  const base = defaultModifierChoices(item)

  for (const group of item.groups ?? []) {
    const picked = preset.choices[group.id]
    if (Array.isArray(picked) && (picked.length > 0 || group.min === 0))
      base[group.id] = picked.slice(0, Math.max(1, group.max))
  }

  return base
}

/**
 * Partition complementary menu items into "Add sides", "Add desserts", and
 * "More to explore" rails for a dish detail screen.
 */
export function selectCrossSellGroups<TItem extends CatalogItem & { popular?: boolean }>(
  sections: Array<{ name: string, items: TItem[] }>,
  currentItemId: number,
  limits: { sides?: number, desserts?: number, explore?: number } = {},
): CrossSellGroups<TItem> {
  const maxSides = limits.sides ?? 4
  const maxDesserts = limits.desserts ?? 4
  const maxExplore = limits.explore ?? 8
  const sides: TItem[] = []
  const desserts: TItem[] = []
  const explore: TItem[] = []
  const used = new Set<number>([currentItemId])

  const sidePattern = /\b(side|sides|fries|potato|rice|beans|salad|soup|bread|chips|guac|salsa|appetizer|starter|bacon)\b/i
  const dessertPattern = /\b(dessert|desserts|sweet|sweets|pastry|pastries|bakery|cake|cookie|muffin|croissant|brownie|churro|ice cream|pie|tart|donut)\b/i

  for (const section of sections) {
    const secName = String(section.name ?? '')

    for (const item of section.items) {
      if (used.has(item.id))
        continue

      const hay = `${secName} ${item.name}`

      if (dessertPattern.test(hay) && desserts.length < maxDesserts) {
        desserts.push(item)
        used.add(item.id)
      }
      else if (sidePattern.test(hay) && sides.length < maxSides) {
        sides.push(item)
        used.add(item.id)
      }
    }
  }

  for (const section of sections) {
    for (const item of section.items) {
      if (used.has(item.id) || explore.length >= maxExplore)
        continue

      explore.push(item)
      used.add(item.id)
    }
  }

  // Prefer popular items first in each cross-sell group.
  const byPop = (a: TItem, b: TItem) => Number(Boolean(b.popular)) - Number(Boolean(a.popular))
  sides.sort(byPop)
  desserts.sort(byPop)
  explore.sort(byPop)

  return { sides, desserts, moreToExplore: explore }
}

/** Live progress & completion state for one modifier group inside a dish configurator. */
export interface ModifierGroupProgress {
  selectedCount: number
  min: number
  max: number
  required: boolean
  satisfied: boolean
  remainingToMin: number
  atMax: boolean
}

/** Compute live selection progress for a modifier group so UIs can show Required -> Done and X of Y counters. */
export function modifierGroupProgress(
  group: Pick<ModifierGroup, 'min' | 'max'>,
  chosenIds: readonly number[] | undefined,
): ModifierGroupProgress {
  const selectedCount = Array.isArray(chosenIds) ? chosenIds.length : 0
  const min = Math.max(0, Math.round(Number(group.min) || 0))
  const max = Math.max(1, Math.round(Number(group.max) || 1))
  const required = min > 0
  const satisfied = selectedCount >= min
  return {
    selectedCount,
    min,
    max,
    required,
    satisfied,
    remainingToMin: Math.max(0, min - selectedCount),
    atMax: max > 1 && selectedCount >= max,
  }
}

/** Evaluate whether a customer can earn platform credit for submitting a menu dish photo after delivery. */
export function evaluateMenuPhotoReward(input: {
  enabled: boolean
  rewardCents: number
  orderDelivered: boolean
  alreadySubmitted: boolean
}): MenuPhotoRewardEvaluation {

  const rewardCents = Math.max(0, Math.round(Number(input.rewardCents) || 0))
  if (!input.enabled || rewardCents <= 0)
    return { eligible: false, rewardCents: 0, reason: 'disabled' }
  if (input.alreadySubmitted)
    return { eligible: false, rewardCents: 0, reason: 'already_submitted' }
  if (!input.orderDelivered)
    return { eligible: false, rewardCents, reason: 'not_delivered' }

  return { eligible: true, rewardCents }
}

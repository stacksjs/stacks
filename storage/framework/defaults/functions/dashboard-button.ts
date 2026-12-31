/**
 * The colour classes of a dashboard `<Button>` variant.
 *
 * Shared by the button's server render and its client script. The client half
 * exists for callers that bind `:variant` to client state - the migration
 * plan's confirm button turns `danger` when the plan is destructive - which
 * the server render never sees, so the button kept the variant it was first
 * painted with (stacksjs/stacks#3180).
 */

export const buttonVariantClasses: Record<string, string> & { primary: string } = {
  primary: 'bg-gradient-to-b from-blue-500 to-blue-600 text-white shadow-sm shadow-blue-600/25 not-disabled:not-aria-disabled:hover:from-blue-400 not-disabled:not-aria-disabled:hover:to-blue-500 not-disabled:not-aria-disabled:hover:shadow-md not-disabled:not-aria-disabled:hover:shadow-blue-600/30 not-disabled:not-aria-disabled:active:from-blue-600 not-disabled:not-aria-disabled:active:to-blue-700 not-disabled:not-aria-disabled:active:shadow-sm dark:from-blue-600 dark:to-blue-700 dark:not-disabled:not-aria-disabled:hover:from-blue-500 dark:not-disabled:not-aria-disabled:hover:to-blue-600',
  secondary: 'bg-white/85 dark:bg-white/10 text-neutral-800 dark:text-neutral-100 border border-black/10 dark:border-white/10 shadow-sm not-disabled:not-aria-disabled:hover:bg-white dark:not-disabled:not-aria-disabled:hover:bg-white/15 not-disabled:not-aria-disabled:hover:border-black/15 dark:not-disabled:not-aria-disabled:hover:border-white/20 not-disabled:not-aria-disabled:active:bg-neutral-100 dark:not-disabled:not-aria-disabled:active:bg-white/6 not-disabled:not-aria-disabled:active:shadow-none',
  outline: 'bg-transparent text-neutral-700 dark:text-neutral-200 border border-black/15 dark:border-white/15 not-disabled:not-aria-disabled:hover:text-neutral-900 dark:not-disabled:not-aria-disabled:hover:text-white not-disabled:not-aria-disabled:hover:bg-black/5 dark:not-disabled:not-aria-disabled:hover:bg-white/10 not-disabled:not-aria-disabled:hover:border-black/25 dark:not-disabled:not-aria-disabled:hover:border-white/25 not-disabled:not-aria-disabled:active:bg-black/10 dark:not-disabled:not-aria-disabled:active:bg-white/14',
  ghost: 'bg-transparent text-neutral-600 dark:text-neutral-300 not-disabled:not-aria-disabled:hover:text-neutral-900 dark:not-disabled:not-aria-disabled:hover:text-white not-disabled:not-aria-disabled:hover:bg-black/6 dark:not-disabled:not-aria-disabled:hover:bg-white/10 not-disabled:not-aria-disabled:active:bg-black/12 dark:not-disabled:not-aria-disabled:active:bg-white/14',
  danger: 'bg-gradient-to-b from-red-600 to-red-700 text-white shadow-sm shadow-red-700/25 not-disabled:not-aria-disabled:hover:from-red-500 not-disabled:not-aria-disabled:hover:to-red-600 not-disabled:not-aria-disabled:hover:shadow-md not-disabled:not-aria-disabled:hover:shadow-red-700/30 not-disabled:not-aria-disabled:active:from-red-700 not-disabled:not-aria-disabled:active:to-red-800 not-disabled:not-aria-disabled:active:shadow-sm',
  success: 'bg-gradient-to-b from-green-700 to-green-800 text-white shadow-sm shadow-green-800/25 not-disabled:not-aria-disabled:hover:from-green-600 not-disabled:not-aria-disabled:hover:to-green-700 not-disabled:not-aria-disabled:hover:shadow-md not-disabled:not-aria-disabled:hover:shadow-green-800/30 not-disabled:not-aria-disabled:active:from-green-800 not-disabled:not-aria-disabled:active:to-green-900 not-disabled:not-aria-disabled:active:shadow-sm',
  warning: 'bg-gradient-to-b from-amber-700 to-amber-800 text-white shadow-sm shadow-amber-800/25 not-disabled:not-aria-disabled:hover:from-amber-600 not-disabled:not-aria-disabled:hover:to-amber-700 not-disabled:not-aria-disabled:hover:shadow-md not-disabled:not-aria-disabled:hover:shadow-amber-800/30 not-disabled:not-aria-disabled:active:from-amber-800 not-disabled:not-aria-disabled:active:to-amber-900 not-disabled:not-aria-disabled:active:shadow-sm',
  /**
   * No chrome at all: the caller supplies every visual through `class`.
   *
   * For an affordance that has to sit inside someone else's layout and carry
   * no box of its own - a sortable table header fills its `<th>`, and the
   * padding and fixed height the sizes impose would change the header row.
   * What it still gets, and the reason to come through this component rather
   * than write a raw `<button>`, is the shared focus-visible ring, the
   * disabled and aria-disabled handling, and the press feedback.
   * See stacksjs/stacks#2926.
   */
  bare: ''
}

export const buttonSizeClasses: Record<string, string> & { md: string } = {
  xs: 'text-[11px] px-2 py-1 rounded-md gap-1 h-6',
  sm: 'text-[12px] px-2.5 py-1 rounded-md gap-1.5 h-7',
  md: 'text-[13px] px-3 py-1.5 rounded-lg gap-1.5 h-8',
  lg: 'text-[14px] px-4 py-2 rounded-lg gap-2 h-9',
}

export const buttonIconOnlySizeClasses: Record<string, string> & { md: string } = {
  xs: 'h-6 w-6 rounded-md',
  sm: 'h-7 w-7 rounded-md',
  md: 'h-8 w-8 rounded-lg',
  lg: 'h-9 w-9 rounded-lg',
}

/**
 * The variant's classes as a `:class` object: every class any variant sets,
 * each on or off, so a live change removes the first paint's colour instead
 * of stacking on it. Classes the caller passed in `class` are left alone even
 * when a variant also uses them.
 */
export function buttonVariantToggles(variant: unknown, callerClass: unknown = ''): Record<string, boolean> {
  const own = new Set(String(callerClass || '').split(/\s+/).filter(Boolean))
  const wanted = new Set((buttonVariantClasses[String(variant)] ?? buttonVariantClasses.primary).split(/\s+/).filter(Boolean))
  const all = new Set(Object.values(buttonVariantClasses).flatMap(list => list.split(/\s+/)).filter(Boolean))
  const entries: Array<[string, boolean]> = [...all]
    .filter(token => !own.has(token))
    .map(token => [token, wanted.has(token)])
  for (const token of own)
    entries.push([token, true])
  return Object.fromEntries(entries)
}

/**
 * Combined reactive `:class` map for both variant and size props so dynamic
 * `:size` bindings (such as `<CopyButton size="xs" />`) never fall back to the
 * server default `md` height.
 */
export function buttonStateToggles(
  variant: unknown,
  size: unknown = 'md',
  iconOnly: unknown = false,
  callerClass: unknown = '',
): Record<string, boolean> {
  const variantKey = String(variant)
  const sizeKey = String(size)
  const own = new Set(String(callerClass || '').split(/\s+/).filter(Boolean))
  const wanted = new Set((buttonVariantClasses[variantKey] ?? buttonVariantClasses.primary).split(/\s+/).filter(Boolean))

  if (variantKey !== 'bare') {
    const sizeMap = iconOnly ? buttonIconOnlySizeClasses : buttonSizeClasses
    const sizeTokens = (sizeMap[sizeKey] ?? sizeMap.md).split(/\s+/).filter(Boolean)
    for (const token of sizeTokens)
      wanted.add(token)
  }

  const all = new Set([
    ...Object.values(buttonVariantClasses),
    ...Object.values(buttonSizeClasses),
    ...Object.values(buttonIconOnlySizeClasses),
  ].flatMap(list => list.split(/\s+/)).filter(Boolean))
  const entries: Array<[string, boolean]> = [...all]
    .filter(token => !own.has(token))
    .map(token => [token, wanted.has(token)])
  for (const token of own)
    entries.push([token, true])
  return Object.fromEntries(entries)
}

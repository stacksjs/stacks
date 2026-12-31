/**
 * Shared zero-specificity micro-interaction preflight and link shortcuts for
 * Stacks applications (`stacksjs/stacks#3788`).
 *
 * Register `interactionPreflight` in `config/css.ts` `preflights` alongside
 * `selectPreflight`, and spread `INTERACTION_SHORTCUTS` into `shortcuts`:
 *
 * 1. Zero specificity via `:where()`: any component or utility that defines
 *    its own transition, focus ring, or cursor wins without a specificity
 *    contest.
 * 2. Paint and transform-composition properties only (never `width`, `height`,
 *    or `all`) at `150ms ease-in-out`. Motion nudges stay strictly inside
 *    `@media (prefers-reduced-motion: no-preference)`, while colour and fill
 *    fades still ease under `@media (prefers-reduced-motion: reduce)`.
 * 3. Link helpers ship as `ts-css` shortcuts (`link-underline`, `link-quiet`,
 *    `link-fade`) so unlayered utilities outrank scoped marketing stylesheets.
 * 4. The `--t-interactive` token lives on `html`, not `:root`, so it never
 *    reads as a theme palette block.
 */

export interface InteractionPreflight {
  readonly getCSS: () => string
}

/** Everything a pointer or keyboard can act on. */
export const INTERACTIVE = 'a[href], button, summary, [role="button"], [role="tab"], input[type="submit"], input[type="button"], label[for]'

export const INTERACTION_CSS = `
html { --t-interactive: 150ms ease-in-out; }

:where(${INTERACTIVE}) {
  transition-property: color, background-color, border-color, opacity, box-shadow, text-decoration-color, transform, translate, scale, filter;
  transition-duration: 150ms;
  transition-timing-function: ease-in-out;
}

/* Trailing arrows lead the eye toward where the link goes. */
:where([class*="i-hugeicons-arrow-right"], [class*="i-hugeicons-arrow-up-right"], [class*="i-hugeicons-link-forward"]) {
  display: inline-block;
  transition: translate 150ms ease-in-out;
}

:where(${INTERACTIVE}, input, select, textarea):focus-visible {
  outline: 2px solid var(--focus-ring, var(--accent, currentColor));
  outline-offset: 2px;
}

:where(button, [role="button"], input[type="submit"], input[type="button"]):is(:disabled, [aria-disabled="true"]) { cursor: not-allowed; }
:where(button, a, [role="button"], input):is(:disabled, [aria-disabled="true"]):is(:hover, :active) {
  translate: none !important;
  scale: none !important;
  filter: none !important;
}

@media (prefers-reduced-motion: no-preference) {
  :where(a, button, [role="button"]):hover > :where([class*="i-hugeicons-arrow-right"], [class*="i-hugeicons-arrow-up-right"], [class*="i-hugeicons-link-forward"]):last-child { translate: 2px 0; }
}

@media (prefers-reduced-motion: reduce) {
  :where(${INTERACTIVE}) { transition-property: color, background-color, border-color, opacity, box-shadow, text-decoration-color; }
}
`

/**
 * Shared ts-css preflight object, ready to pass in `config/css.ts`
 * `preflights: [selectPreflight, interactionPreflight]`.
 */
export const interactionPreflight: InteractionPreflight = {
  getCSS: () => INTERACTION_CSS,
}

/**
 * Link flavours, registered as ts-css shortcuts in `config/css.ts`:
 *
 * - `link-underline`: underline at 40% opacity that fills to currentColor on hover
 * - `link-quiet`: no underline at rest; underline eases in with subtle dim on hover
 * - `link-fade`: quiet opacity dim for logos or wordmarks, never a colour swap
 */
export const INTERACTION_SHORTCUTS: Record<string, string> = {
  'link-underline': '[text-decoration-line:underline] [text-decoration-thickness:1px] [text-underline-offset:4px] '
    + '[text-decoration-color:color-mix(in_srgb,currentColor_40%,transparent)] hover:[text-decoration-color:currentColor]',
  'link-quiet': '[text-decoration-line:underline] [text-decoration-thickness:1px] [text-underline-offset:4px] '
    + '[text-decoration-color:transparent] hover:[text-decoration-color:currentColor] hover:[opacity:0.85]',
  'link-fade': 'hover:[opacity:0.85]',
}

/** CamelCase companion export for `INTERACTION_SHORTCUTS`. */
export const interactionShortcuts: Record<string, string> = INTERACTION_SHORTCUTS

# Stacks Implementation Target

Disclosed reference for `stacks-image-to-code`. Load once the images are analyzed and you start writing stx. Return to [SKILL.md](../SKILL.md) for the image workflow.

## 12. THE STACKS IMPLEMENTATION TARGET

This is the retargeted core of the skill. After analysis, you implement in Stacks, not React/Next. Every construct below is verified against the Stacks stack. Do not invent APIs.

### 12.A Templating: stx (not JSX)

- A page/component is a `.stx` file with optional `<script>`, `<template>` (or bare markup), and `<style>` blocks.
- Pages/views live in `resources/views/*.stx`, components in `resources/components/*.stx`, layouts in `resources/layouts/*.stx`.
- Script types: `<script server>` (SSR only, stripped from client, safe for DB/secrets/data), `<script client>` (browser only), `<script>` (runs on server and ships to client). There is no `'use client'` / RSC split; use these script types instead.
- Props: `const { title = '' } = defineProps<Props>()`.
- Interpolation `{{ value }}`, filters `{{ price | currency }}`. Directives `@if / @foreach / @for / @layout / @section / @yield / @seo`. Vue-style bindings `:class`, `@click`, `x-if` also work.
- Auto-imported components: use `<Card />` directly, no import. Slots via `<slot />`.
- Style tokens: use CSS custom properties in the `<style>` block.

HARD BANS inside stx `<script>` blocks: never `var`, never `document.*`, never `window.*`. Use signals + composables + directives instead.

For full templating and directive mechanics, see **stacks-stx**.

### 12.B Reactivity: stx signals (not React hooks)

Auto-available inside stx (no import):
- `state(initial)` → signal. Read `count()`, write `count.set(v)`, `count.update(n => n + 1)`.
- `derived(() => ...)` → computed signal.
- `effect(() => ...)` → reactive side-effect.
- Also: `computed`, `watch`, `useRef('name')`, `useToggle`, `useCounter`.

Translation: `useState` → `state`, `useMemo` → `derived`, `useEffect` → `effect`, `useRef` → `useRef`.

### 12.C Styling: ts-css (Tailwind-compatible)

ts-css utility syntax is identical to Tailwind: `grid grid-cols-1 md:grid-cols-3 gap-6`, `min-h-[100dvh]`, `max-w-7xl mx-auto`, arbitrary values `text-[11px]`, state variants `hover: focus: active: disabled: group-hover:`, responsive `sm: md: lg: xl: 2xl:`. Use the HTML `class` attribute. Scoped CSS goes in the `.stx` `<style>` block. See **stacks-ts-css**.

### 12.D Design-system foundation: Stacks UI (not Fluent/shadcn/Carbon)

One system per project = the Stacks stack. Do NOT tell the user to `npm install` Fluent, Carbon, Material, Radix, or shadcn into a Stacks app.

- **Stacks UI** (`@stacksjs/ui/components`): installed typed component exports;
  STX component tags resolve through the configured plugin. Use native mobile
  or desktop components through their host-specific bridge guidance rather than
  assuming a tag proves a native implementation exists.
- Style with ts-css, icon with Iconify.

Keep the honesty principle: use the real official thing, do not hand-recreate tokens. In Stacks the real official thing is Stacks UI + ts-css. Aesthetic directions (glassmorphism, bento, brutalism, editorial, aurora) are still built with native CSS + ts-css. See **stacks-ui**.

### 12.E Icons: Iconify `i-*` (not lucide/phosphor npm)

stx ships 200K+ Iconify icons as utility classes: `<i class="h-6 w-6 text-gray-500 i-hugeicons-book-open"></i>` or any collection `i-{collection}-{name}` (e.g. `i-ph-arrow-right`, `i-tabler-check`). Default collection is hugeicons. Keep one collection per project and standardize stroke weight. NEVER hand-roll SVG icon paths. NEVER `npm install lucide-react` or similar.

### 12.F Fonts: config + `<link>` / `@font-face` (not next/font)

Font metadata lives in the Stacks `fonts` config (title/text per surface). Actual loading: self-host with `@font-face` + `font-display: swap`, or `<link rel="preconnect">` + stylesheet in the layout `.stx` `<head>`. There is no `next/font`. Never block render on a webfont; always `display: swap`. Font choices from stacks-design-taste (Geist, Satoshi, Cabinet Grotesk, serif discipline, the Inter-as-default ban) still apply; only the loading mechanism changes.

### 12.G Images: `<img>` + asset pipeline (not next/image)

Use standard `<img>` with explicit `width`/`height` to reserve space and avoid CLS. stx has an asset pipeline with image optimization; heavy asset handling goes through `@stacksjs/storage`. Placeholder photography: `https://picsum.photos/seed/{descriptive-seed}/{w}/{h}`. Use real images, not div fake screenshots; use real SVG logos via Simple Icons / Iconify.

### 12.H Dark mode

ts-css `dark:` variant (`bg-white dark:bg-neutral-900`). Runtime toggle via
`useColorMode()` / `useDark()`. Utility theme config lives in `config/css.ts`;
STX topology lives in `config/ui.ts`.

### 12.I Motion: CSS + composables (no GSAP / Motion / Framer)

Stacks ships no animation library. Do NOT import `motion/react`, `gsap`, or `framer-motion`. Translate motion as follows.

- **Transitions / hover / micro-interactions:** ts-css `transition`, `duration-*`, `ease-*`, `hover:` / `active:` states, and CSS keyframes in `<style>`. Animate ONLY `transform` and `opacity`.
- **Scroll-reveal / enter-on-scroll:** composables `useIntersectionObserver(target, cb, opts)`, `useElementVisibility(target)`, `useLazyLoad`, `useInfiniteScroll`. Toggle a ts-css class when visible. This replaces Motion `whileInView` and simple scroll triggers.
- **Scroll-driven / pinned / horizontal-pan:** prefer CSS scroll-driven animations (`animation-timeline: view()` / `scroll()`). Use `position: sticky` + `top: 0` for sticky-stack layouts. This replaces GSAP ScrollTrigger sticky-stack and horizontal-pan.
- **Pointer / magnetic / parallax:** `useMouse()`, mouse-in-element style tracking, and `useDeviceOrientation()` for parallax. Drive a CSS custom property (`el.style.setProperty('--x', ...)` in its subscription callback), never signal state per frame.
- **Reduced motion (mandatory when MOTION_INTENSITY > 3):** gate with CSS `@media (prefers-reduced-motion: reduce)` AND/OR `useMediaQuery('(prefers-reduced-motion: reduce)')`.
- **Sizing:** `useResizeObserver()`, `useWindowSize()`.

FORBIDDEN (hard bans): `window.addEventListener('scroll', ...)`, `requestAnimationFrame` loops that write signal state every frame for scroll, and `var` / `document.*` / `window.*` in stx scripts. Use `useEventListener`, composables, and CSS scroll-driven animations instead.

**Allowed composables (do not invent others):**
Reactive: `state` `derived` `effect` `computed` `watch` `useRef` `useToggle` `useCounter`.
UI/scroll/motion: `useIntersectionObserver` `useElementVisibility` `useLazyLoad` `useInfiniteScroll` `useMouse` `useDeviceOrientation` `useResizeObserver` `useWindowSize` `useMediaQuery` `useColorMode` `useDark` `useEventListener` `useKeyboard` `useClickOutside` `useFullscreen` `useIdle`.
Data/util: `useFetch` `useQuery` `useMutation` `useStorage`/`useLocalStorage`/`useSessionStorage` `useCookie` `useDebounce`/`useDebouncedValue` `useThrottle` `useInterval` `useTimeout` `useAsync` `useHead` `useSeoMeta` `useRoute`/`useRouter` `useWebSocket`/`useChannel`.

If the design needs something not in this list, use plain CSS or a standard DOM API inside `<script client>` (still no bare `window.*` / `document.*`; use `useEventListener` / composables), or defer to **stacks-composables**.

### 12.J Signature component sketches, retargeted to stx

Build the matching stx components with ts-css utilities. Reference patterns:

- **Pristine gapless bento grid:** `<div class="grid gap-px grid-cols-2 md:grid-cols-4 bg-neutral-200 dark:bg-neutral-800">` with cells `class="p-8 bg-white dark:bg-neutral-950"`. One framing move, no nested cards.
- **Sticky-stack cards:** each card `class="sticky top-0"` inside a tall container; offset with incremental `top` values via inline style or ts-css arbitrary `top-[...]`. No GSAP pin.
- **Scroll-reveal float-up:** target starts `class="opacity-0 duration-700 ease-out transition translate-y-6"`; a `useIntersectionObserver` toggles `opacity-100 translate-y-0` when visible.
- **Horizontal-pan strip:** a track with `class="flex gap-8"` inside `overflow-x-auto`, or CSS scroll-driven `animation-timeline: scroll()` for auto-pan. No GSAP.
- **Magnetic button / parallax:** in its subscription callback, read `useMouse()` and set `--x` / `--y` custom properties the CSS `transform` consumes. Never per-frame signal writes.
- **Glass panel:** `class="bg-white/60 dark:bg-neutral-900/50 border border-white/20 backdrop-blur-md"`. Use sparingly and with reason.

Do not leave any React/JSX/`motion`/`gsap`/`next` in the implementation.

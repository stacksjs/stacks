---
name: stacks-stx
description: Use for stx templates - syntax, components, directives, signals, SSR, hydration, traps.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# STX Templating Engine

STX is the sole templating and component framework in Stacks (SSR, streaming, hydration, signals, client routing, SEO, i18n). For visual design quality, pair with `stacks-design-taste` (or `stacks-design-soft` / `stacks-design-minimalist` / `stacks-design-brutalist` / `stacks-redesign`).

For silent-failure traps, hydration debugging, SEO directives (`@seo`, `@meta`, `@structuredData`), and programmatic scaffolding, read [references/traps-and-seo.md](references/traps-and-seo.md).

## Key Paths

- STX config: `config/ui.ts` (`StxOptions` from `@stacksjs/stx`)
- CSS config: `config/css.ts` (`@stacksjs/ts-css/engine`)
- Plugin: `bun-plugin-stx` in `bunfig.toml` (`[serve.static] plugins = ["bun-plugin-stx"]`)
- Build cache + route manifest: `storage/framework/stx/` (gitignored; safe to delete)
- Views / Components / Layouts / Partials: `resources/views/`, `resources/components/`, `resources/views/layouts/`, `resources/partials/`

## Mandatory Rules

1. **STX only** - never write vanilla JS (`var`, `document.*`, `window.*`) in templates.
2. **Callable signals** - read `count()`, replace `count.set(v)`, update `count.update(v => v + 1)`. Do not use Vue `.value` in STX templates or `resources/functions/`.
3. **Pre-paint appearance** - use `@appearanceBootstrap({...})` instead of raw inline `<script>` blocks touching `localStorage`/`matchMedia`/`document` (receives CSP nonce automatically and validates allowlists).

```stx
@appearanceBootstrap({
  storageKey: 'app-appearance',
  appearance: { key: 'sidebarStyle', attribute: 'appearance', allowed: ['macos', 'arc'], default: 'macos' },
  colorMode: { key: 'colorMode', attribute: 'color-mode', default: 'system' },
})
```

## Template Structure, Loops, and Form Binding

```html
<script client>
const count = state(0)
const query = state('')
const showDescription = state(true)
const searchInput = useRef('searchInput')

function openSearch(): void {
  showDescription.set(true)
  void nextTick(() => searchInput.current?.focus())
}
</script>

<template>
  <div class="container">
    <input ref="searchInput" x-model.trim="query" type="search">
    <p :if="showDescription()">Count: {{ count() }}</p>
    <button type="button" @click="count.update(v => v + 1)">Increment</button>
  </div>
</template>
```

- **Two-way form state:** use `x-model` (with `.trim` or `.number`) bound to a bare signal name (`x-model="query"`), not `:value` + `@input`. Supports text, textarea, select, radio, boolean checkboxes, and checkbox arrays. Keep a dedicated signal per field (nested expressions like `x-model="user.name"` are not writable).
- **Client loop conditionals:** `<template :for="(field, index) in fields()">` creates a client scope; `@if` / `@elseif` / `@else` chains reading loop aliases compile into reactive runtime chains. Do not mix server context variables into a client loop chain.
- **Structural DOM refs:** pair `useRef('name')` with `nextTick()` when focusing or measuring elements inserted by `:if` or a modal.

## Request, State, and Delivery Boundaries

- **Server vs client:** `<script server>` runs per render; `<script client>` runs in the browser. Top-level JSON-serializable values exported by `<script server>` can be referenced by name in `<script client>` without overwriting client declarations. `defineClientPayload({ title, posts })` in the server block sends exactly those names instead, typed in the client and with nothing else in the page source: use it whenever the server block also holds private data. Use `~/path` or `@/path` for project-root imports in `<script server>`.
- **`requestContext` vs `cookies`:** `requestContext` (`requestContext.site()`, flash errors) is installed only by live Stacks web servers (`buddy dev`/`buddy serve`) and throws in static/SSG builds. Render-local `cookies` is always available (live request cookies or `{}` in static builds); treat cookie presence as a UI hint only and enforce auth on API routes.
- **Browser auto-imports:** eager runtime globals, compiler bindings, and demand-inline composables (`useForm`, `useCompletion`, `useIntersectionObserver`, `useScroll`, `useMouse`, `useParallax`) are distinct. `storage/framework/browser-auto-imports.json` is ambient-only; inspect `stacks-composables/BROWSER.md` for exact contracts. Entry bindings do not leak into imported `.ts` modules. Rendered HTML must never contain a bare `import '@stacksjs/browser'`: browsers cannot resolve it, so seeing one means the bundle step was skipped.
- **Account-scoped kept state:** use `keptState` / `cachedQuery` with `setKeptScope` (and `forgetKeptState` on sign-out). Call `clearServerData(key?)` after mutations invalidate SSR hydration data.
- **Live API reads with offline workers:** pass `{ cache: 'no-store' }` to `fetch()` and return `Cache-Control: private, no-store` from endpoints whose stale cache would mislead live job/status UI.

## Configuration (`config/ui.ts`)

```typescript
import type { StxOptions } from '@stacksjs/stx'

export default {
  componentsDir: 'components',
  layoutsDir: 'views/layouts',
  partialsDir: 'partials',
} satisfies StxOptions
```

Import `StxOptions` from the installed `@stacksjs/stx` and use `satisfies`; `defaultViews` defaults to mounted default route bundles.

## Gotchas

- **Client vs server boundary:** any `:attr`/`:if`/`:for` on an element hands its subtree to the client runtime (never wrap `@foreach` in `:if`); inside server `@foreach`, interpolate into attributes (`@click="fn({{ item.id }})"`, `:text="qty({{ item.id }})"`), never nest `{{ }}`.
- **Signals stay local to `<script client>`:** declare `state()` directly in the file's `<script client>` (not returned from a factory). Each component bundles separately, so module-level `state()` is not shared across components (use `useStore()` or `CustomEvent`). Mirror imported signals with a local `derived()` whose name does not collide with `resources/functions/*`.
- **Silent blanks:** `@if (__name)` is always false (`__` keys are withheld from conditions; derive a plain flag); optional component props need `typeof x === 'undefined' ? fallback : x` (bare `x ?? fallback` throws under `route.serve()`); dynamic bracket access `{{ map[item.key] }}` renders empty (precompute in `<script server>`); `{{ val }}` in `<script client>` is already serialized (never wrap in `JSON.stringify`).
- **Cloak and sticky:** `:if` emits `x-cloak` (invisible without JS; use `:hidden` + `[hidden]{display:none !important}` for no-JS visibility). Scoped component wrappers break `position: sticky` unless `body > div[data-stx-scope] { display: contents; }`.
- **Component tag case is semantic:** `<Input v-model:value="query">` is a paired component; lowercase `<input x-model="query">` is a native void element. Keep component tags PascalCase.
- **Double-submit CSRF:** bare `fetch()` on POST/PUT/PATCH/DELETE gets 403; use `useMutation` / `useFetch` which auto-echo `X-CSRF-Token`.
- **Dev reloads:** new view files and edits to `.ts` modules imported by `<script server>` require a dev-server restart.
- **Deep traps, SEO directives, and diagnostics:** read [references/traps-and-seo.md](references/traps-and-seo.md) before guessing when a page is inert or renders blank.

# STX Traps, Diagnostics, SEO Directives, and Scaffolding

Deep reference for `stacks-stx`. Load when debugging silent STX failures, authoring SEO directives, or scaffolding STX files programmatically.

## Table of Contents

- [Diagnosing inert pages](#diagnosing-inert-pages)
- [Silent client and hydration traps](#silent-client-and-hydration-traps)
- [Server script, partial, and component prop traps](#server-script-partial-and-component-prop-traps)
- [Routing, dev server, and CSRF traps](#routing-dev-server-and-csrf-traps)
- [SEO directives](#seo-directives)
- [Programmatic scaffolding](#programmatic-scaffolding)

## Diagnosing inert pages

When markup renders fine but `@click`, `:if`, or `{{ sig() }}` does nothing:

1. Check `document.body.getAttribute('data-stx')` in the browser console. `__stx_setup_*` means the page registered; missing or `data-stx-auto` means the compiler did not see a `<body>` in the page file or did not see any local signals.
2. Run `window.__stx_latestSetup()` in the console to surface any exception thrown during `DOMContentLoaded` setup (an uncaught throw aborts setup before any directive binds).
3. If `{{ anything }}` renders literally with `x-cloak`, `<script server>` threw or failed to execute. Check stderr for `[stx] server <script> ... Cause: ...`.

## Silent client and hydration traps

- **Any `:attr`, `:if`, or `:for` binding hands its subtree to the client runtime.** Never wrap server `@foreach` or `@if` inside a client-bound element (such as `<div :if="open()">@foreach(...)</div>`) because server constants do not exist in client scope. Keep the binding on a trigger element (such as `aria-expanded`) and drive visibility with CSS (`header:has(button[aria-expanded='true']) .menu`).
- **Client bindings inside server `@foreach`:** attribute interpolation works (`@click="addOne({{ item.id }})"`, `:if="qtyOf({{ item.id }}) > 0"`, `:text="qtyOf({{ item.id }})"`). Never nest mustaches (`{{ qtyOf({{ item.id }}) }}`) or pass a server loop var to a client mustache (`{{ qtyOf(item.id) }}`).
- **Signals must be declared directly in that file's `<script client>`.** Destructuring a signal returned from an imported factory (`const { open } = makeState({ state })`) hides it from the compiler and leaves bindings inert. Declare `const open = state(false)` in `<script client>` and pass the signal bag into imported handler functions instead.
- **Each component bundles separately.** A module-level `state()` imported by two components creates two independent signals. Share cross-component state through `useStore('name')` or a `CustomEvent` on `globalThis`.
- **Template expressions only see local `<script client>` declarations.** Calling an imported signal directly in markup fails hydration (`<name> is not defined`). Mirror it with a local `const localName = derived(() => imported())`, and pick a name that does not collide with an imported or auto-imported `resources/functions/*` symbol (a collision renames the local at bundle time while markup still reads the original name).
- **`:if` adds `x-cloak` (`display: none !important` until hydration).** Content that must stay visible without JS should use `:hidden="..."` paired with `[hidden] { display: none !important; }` (because display utilities like `flex` or `grid` beat the browser default `[hidden]`).
- **`div[data-stx-scope]` breaks `position: sticky`.** A component with `<script client>` is wrapped in `<div data-stx-scope="...">`, which becomes the sticky containing block. Add `body > div[data-stx-scope] { display: contents; }` when a sticky header lives inside a scoped component.
- **Component `:prop` expressions vs `derived()`.** Passing a compound expression like `:open="!!config()"` can read once at hydration; bind a `derived()` (`const isOpen = derived(() => config() !== null)` then `:open="isOpen()"`) when the child must react to changes.
- **`:if` lifecycle hooks.** Components inside `:if` run `onDestroy` on each hide and `onMount` on each show. Always verify modals/drawers on a second open-close-reopen cycle and clean up overlays in `onDestroy`.
- **Dynamic `import()` in `<script client>`** is not split by the page registry; keep shared components lean so heavy imports do not bloat every page.
- **`{{ value }}` inside `<script client>` is already serialized.** Write `const tags = {{ tags }}`, never `{{ JSON.stringify(tags) }}` (double-serialization hands the client a JSON string whose `.length` and `.includes()` silently misbehave).
- **Static classes cannot be removed by `:class`.** Bound `:class` adds to static classes; start hidden with a base class and toggle an active/show class.

## Server script, partial, and component prop traps

- **`@if (__name)` is silently false.** STX withholds `__`-prefixed context keys from condition expressions (`@if`, `@elseif`, `@unless`) as a security contract. Derive a plain boolean/count in `<script server>` (`const hasRows = __rows.length > 0`) and test that instead.
- **Optional component props under `route.serve()` vs `bun-plugin-stx`.** Under `route.serve()`, omitted attributes are undeclared identifiers (not `undefined`), so bare `x ?? default` throws a ReferenceError and blanks the entire component. Guard optional props with `typeof x === 'undefined' ? default : x`, or pass every attribute explicitly. Attributes are always strings, so pass boolean flags as `'1'`/`''` (`'false'` is truthy).
- **Temporal Dead Zone in `<script server>`.** Referencing a `const` declared later in the same `<script server>` throws inside the IIFE and can render layout source text with no error page. Declare bindings strictly before use.
- **Dynamic bracket access renders empty.** `{{ labels[item.key] }}` is rejected by the safe evaluator because the key is a member expression (logs `stx warning: ... rendered as an empty string`). Bare identifier keys (`{{ labels[key] }}`) and dot access work; otherwise compute the mapped field in `<script server>`.
- **Route parameters in `<script server>`.** Read dynamic params as `params.slug`, not bare `slug`.
- **Partials (`@include`) rules:**
  - `@include('name')` resolves under `resources/partials/`. Avoid `./` or `../` relative includes because they resolve relative to the layout directory after layout composition.
  - A partial that declares `<script client>` signals must have a **single root element**; sibling roots bind against the outer page scope instead.
  - Have shared partials import their own constants rather than relying on page `<script server>` inheritance (an unimported constant silently renders empty on pages that did not define it).
  - Type inherited page values with `declare const pageTitle: string` so `stx typecheck` passes without emitting code.
- **The `<body>` tag must live in the page/layout, not an `@include` partial.** Otherwise STX stamps `data-stx-auto` and client bindings do not hydrate.
- **`@{{` is Blade's escape for literal braces.** Write `{{ user + '@' + host }}` instead of `{{ user }}@{{ host }}`, which consumes `@` and renders `userhost`.
- **Attribute expressions with `${}` template literals** do not survive attribute interpolation; build JSON strings in `<script server>` and pass the variable.

## Routing, dev server, and CSRF traps

- **Double-submit CSRF on unsafe verbs.** Stacks rejects `POST`/`PUT`/`PATCH`/`DELETE` without an `X-CSRF-Token` header matching the cookie. Use `useMutation` / `useFetch` / `useQuery` (which auto-echo the CSRF header on same-origin requests) instead of bare `fetch()`.
- **Data modules cache for the dev server's lifetime.** Editing `.stx` views reloads per request, while `.ts` modules imported by `<script server>` stay cached until the dev server restarts. New view files under `resources/views/` also require a restart.
- **Stale dev server port holders.** If restarting `./buddy dev` seems to ignore edits, check `lsof -nP -iTCP:3000 -sTCP:LISTEN` to confirm no older process still holds the port.
- **Client router swaps only `<main>`.** Document-level scripts run once per session; component scripts and STX lifecycle hooks handle per-page setup.
- **Two defaults view trees.** App views fall back to `storage/framework/defaults/resources/views/`. `storage/framework/defaults/views/` only mounts `dashboard/` (on the dashboard server) and `system-tray/`.
- **Not-found status in dynamic routes.** Call `notFound()` in `<script server>` to return HTTP 404 instead of a soft-404 200.

## SEO directives

Every argument is an expression evaluated against the template context (`<script server>` variables, render context, and inside `@include`, the partial's `<script server>`). A quoted string is literal text.

```html
<script server>
const seo = { title: post.title, description: post.excerpt, canonical: url, openGraph: { image: post.cover } }
</script>

@seo(seo)                              <!-- or @seo({ ...seo, title }), @seo(buildSeo(post)) -->
@seo(page.seo ?? {})                   <!-- optional per-page object -->
@meta('author', post.author)           <!-- unquoted: expression -->
@meta('description', 'Plain text')     <!-- quoted: literal -->
@meta('keywords', tags)                <!-- array joins with ", " -->
@meta('og:title')                      <!-- reads title, then openGraph.title -->
@metaTag({ httpEquiv: 'refresh', content: '30' })
@structuredData(product)               <!-- object or array; @context defaults to schema.org -->
```

- `@seo` reads only `title`, `description`, `keywords`, `robots`, `canonical`, `openGraph`, `twitter`, `structuredData` (use `openGraph.image`, `canonical`, `openGraph.type`; stray top-level keys warn and are ignored).
- Errors emit `<!-- [SEO Error ...] -->` and log `[stx] @seo(...) in <file>: ...`. A defined `null` renders nothing quietly.
- `@meta` in a page body stages into `<head>`; `@seo`, `@metaTag`, and `@structuredData` emit where placed, so put them inside `<head>` (or call `useSeoMeta({ title, description, ogImage })` in `<script server>`).

## Programmatic scaffolding

```typescript
import { createProject, addComponent, addPage, addStore, addLayout } from '@stacksjs/stx'

await createProject('my-app', { template: 'dashboard' })
await addComponent('UserCard', { props: true, styles: true })
await addPage('about', { layout: 'default' })
await addStore('cart', { persist: true, actions: true })
await addLayout('admin', { nav: true, footer: true })
```

Project templates: `default`, `minimal`, `full`, `blog`, `dashboard`, `landing`.

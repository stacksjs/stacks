---
title: Rex-Style Marketing Page Playbook
description: Step-by-step guide for building a Rex-inspired cinema bento marketing page with server-highlighted animated code demos and zero client hydration overhead in any Stacks application.
---

# Rex-Style Marketing Page Playbook

This playbook documents the exact steps used to build the `stacksjs.com` marketing home page after the presentation architecture of `superlogical.com/rex`. Follow these steps in any Stacks ecosystem app so every product shares the same cinema-bento rhythm, animated code/terminal choreography, zero-runtime performance budget, and accessibility guarantees while keeping its own brand palette and product story.

## Architecture At A Glance

| Layer | File(s) | Responsibility |
|---|---|---|
| Syntax highlighting | `resources/data/highlight.ts` | Server-side TypeScript, CLI, and unified diff HTML tokenizers |
| Structured scene data | `resources/data/home.ts` | Hero timeline cues, 3-up workflow cards, 6-step scripting accordion, 8 pillars, showcase products, FAQs |
| Scroll-triggered nav hook | `resources/data/theme.ts` | Guarded `IntersectionObserver` inside `themeBootScript` (zero extra `<script>` tags) |
| Shared token styles | `public/assets/styles/marketing.css` | `.tok-*` syntax colors and `.diff-row*` gutter/highlight styles |
| Home layout & motion | `public/assets/styles/home.css` | 6px-seam bento grid, continuous hero wallpaper, CSS `clip-path`/`steps()` terminal choreography, light/dark tokens, responsive collapse, `prefers-reduced-motion` |
| Home view | `resources/views/index.stx` | Pure SSR template with zero client `<script>` tags, radio-driven tabs/accordions, checkbox Play/Pause |
| Regression tests | `tests/unit/marketing-rex-layout.test.ts` | Tokenizer escaping, scene data integrity, reduced motion, scroll-nav observer, zero em-dash policy |

## Step 1: Audit Existing Contracts Before Editing

Before changing markup or CSS in an app, check what tests and SEO contracts already pin the marketing page:

1. Check existing route, link, asset, and SEO unit tests (`tests/unit/marketing-*.test.ts`).
2. List every `#fragment` target linked from navigation or footer partials (for example `#main-content`, `#start`, `#subscribe`, `#faq`).
3. Keep all structured data (`Organization`, `WebSite`, `SoftwareApplication`, `FAQPage`) generated from your data files, not duplicated inline.
4. Keep the **zero client `<script>` rule** on static marketing templates: adding a `<script>` tag inside an `.stx` marketing view causes STX to bundle the full client hydration runtime. Keep behavior in pure HTML/CSS (`<input type="radio">`, `<input type="checkbox">`, `<details name="...">`) plus tiny progressive hooks inside `resources/data/theme.ts`.

## Step 2: Add Server-Side CLI And Diff Syntax Highlighting

Never run a syntax highlighter in the browser on every typed character. Slicing raw HTML strings mid-tag breaks markup and triggers layout churn. Instead, pre-tokenize every code block, shell command, and diff hunk inside `<script server>` using `resources/data/highlight.ts`:

1. Export `escapeHtml(code)` so every tokenizer escapes `&`, `<`, and `>` before matching tokens.
2. Keep `highlight(code)` for TypeScript/code snippets (`.tok-com`, `.tok-str`, `.tok-key`, `.tok-bool`, `.tok-fn`, `.tok-prop`).
3. Add `highlightCli(command)` to colorize binaries (`.tok-cmd`), namespaced subcommands like `setup:ai` (`.tok-fn`), flags like `--fail-on` (`.tok-flag`), URLs/strings (`.tok-str`), and operators like `&&` / `|` (`.tok-op`).
4. Add `highlightDiff(lines)` to turn `{ line, kind: 'ctx' | 'add' | 'del', code }[]` into monospace rows with line numbers, `+`/`-` signs, and `highlight(code)` nested inside each row:

```css
/* public/assets/styles/marketing.css */
.tok-cmd { color: #93c5fd; font-weight: 600; }
.tok-flag { color: #c4b5fd; }
.tok-op { color: #f9a8d4; }

.diff-row {
  display: grid;
  grid-template-columns: 2.1ch 1.6ch minmax(0, 1fr);
  gap: 0.45rem;
  padding: 0.06rem 0.55rem;
  border-radius: 4px;
}
.diff-row--add { background: rgba(34, 197, 94, 0.14); }
.diff-row--del { background: rgba(248, 113, 113, 0.14); }
```

## Step 3: Author Synchronized Scene Data

Keep `resources/views/index.stx` clean by defining every animated sequence and section list in `resources/data/home.ts`:

1. **`heroScene`**: One coherent story across all hero panes, with shared millisecond `delayMs` offsets spanning `0ms` to `~2800ms` so the workspace looks alive immediately on arrival:
   - **Left agent/editor pane**: typed user prompt (`kind: 'prompt'`), tool steps (`Read`, `Write`, `Update`), a syntax-highlighted unified diff hunk (`kind: 'diff'`), test verification (`kind: 'pass'`), and final deploy command.
   - **Top-right live dev pane**: dev server boot + HMR updates timed to fire right after the left pane writes files.
   - **Bottom-right deploy pane**: build, DNS/TLS sync, and live URL timed right after tests pass.
   - **Right phone/companion card**: mirrors the same milestones in lockstep.
   - **Character budget**: keep left-pane lines under ~44 chars and right-pane lines under ~28 chars so nothing truncates at `1440px` desktop or `390px` mobile.
2. **`workflowHighlights`**: Exactly 3 compact workflow cards for the 3-up row.
3. **`dxPrimitives`**: 6 interactive CLI/workflow steps, each holding a title, copyable command, pane title, and 3 to 5 terminal output lines.
4. **`corePillars`**: 8 concise capability items for the `4x2` breathing-room icon grid (`i-hugeicons-*` classes only).

## Step 4: Wire The Scroll-Triggered Frosted Navigation Bar

Rex keeps the initial `y = 0` viewport completely free of top navigation chrome so the 3-column bento masthead owns 100% of the frame, then slides a frosted header in as soon as you scroll past the hero.

1. Mark the home page body with `data-home-bento="true"`.
2. Inside `bootTheme()` in `resources/data/theme.ts`, add a guarded `IntersectionObserver` on `.home-hero` (checking `typeof IntersectionObserver !== 'undefined'` and `typeof document.querySelector === 'function'` so unit tests and locked-down browsers stay safe):
   - Sets `data-home-nav="ready"` on `document.documentElement`.
   - Sets `data-home-nav-visible="false"` while `.home-hero` is intersecting and `"true"` once scrolled past.
3. In `public/assets/styles/home.css`, hide `.site-nav` above the viewport only when `html[data-home-nav='ready']` is present, and always reveal it on `data-home-nav-visible='true'` **or** `.site-nav:focus-within` (so keyboard users tabbing from the skip link always see the nav, and no-JS visitors always have full navigation).

## Step 5: Build The 6px Cinema-Bento Grid And Continuous Hero Wallpaper

Define the structural tokens at the top of `public/assets/styles/home.css` for both `:root[data-theme='light']` and `:root[data-theme='dark']`:

```css
:root[data-theme='dark'] {
  --pane-gap: 6px;
  --pane-radius: 14px;
  --pane-inset: clamp(1.5rem, 4.2vw, 4rem);
  --row-h: clamp(660px, calc(100svh - 2 * var(--pane-gap)), 940px);
  --bento-canvas: #080c14;
  --bento-pane: #111726;
  --bento-pane-2: #161f33;
  --bento-ink: #edf1f8;
  --bento-muted: rgba(232, 237, 247, 0.58);
}
```

Key visual rules:
- **Page shell**: `.home-bento` uses `max-width: 120rem; margin-inline: auto; padding: 6px; display: flex; flex-direction: column; gap: 6px;`.
- **Pane contrast instead of heavy borders**: Cards sit on `--bento-canvas` with `border-radius: 14px` and subtle `1px` micro-hairlines (`6%` ink).
- **3-column hero proportions**: `grid-template-columns: minmax(310px, 376px) minmax(0, 2.35fr) minmax(260px, 0.92fr); min-height: var(--row-h);`.
- **Bottom-aligned pitch card**: Flex column with `margin-top: auto` on `.hero-pitch-main` so the app mark, 3-line display title, primary pill CTA, copyable install bar, and monochrome platform icons anchor cleanly to the lower left.
- **Continuous split wallpaper**: Give `.hero-desktop-card` and `.hero-phone-card` matching angled radial/linear gradients derived from your app's own brand accent so the backdrop flows seamlessly across the `6px` seam.
- **Inline lead-in typography**: Render the bright lead sentence inside `<h2>` and the muted explanation inside an inline sibling `<p class="inline-lead-muted">` (`display: inline` inside `.inline-lead-group`). This keeps accessible heading names concise while preserving Rex's flowing single-paragraph cadence and eliminates eyebrow clutter.

## Step 6: Animate Code Writing With CSS `clip-path` + `steps()` And Zero-JS Play/Pause

Pre-compute `--delay`, `--chars`, and `--dur` in `<script server>` for every line, then animate purely in CSS:

```css
@keyframes term-type {
  from { clip-path: inset(0 100% 0 0); }
  to { clip-path: inset(0 0 0 0); }
}

@keyframes term-line {
  from { opacity: 0; transform: translateY(3px); }
  to { opacity: 1; transform: translateY(0); }
}

.term-type {
  display: inline-block;
  white-space: nowrap;
  clip-path: inset(0 100% 0 0);
  animation: term-type var(--dur, 720ms) steps(var(--chars, 24), end) var(--delay, 0ms) both;
}

.term-line {
  opacity: 0;
  transform: translateY(3px);
  animation: term-line 240ms cubic-bezier(0.16, 1, 0.3, 1) var(--delay, 0ms) both;
}
```

Why this works reliably:
- `clip-path: inset(...)` slides cleanly over nested `<span class="tok-*">` elements without splitting HTML tags.
- The full pre-highlighted DOM is present on frame 1, so container height never shifts (`CLS = 0`).
- Wrap tool calls (`Read(config/commerce.ts)`) inside a single `<span class="term-call">` so flex row gaps never add stray whitespace inside parentheses.
- Place `<input type="checkbox" id="hero-pause" class="hero-pause-input">` as the first sibling inside `.home-hero` and `<label for="hero-pause" class="hero-pause-btn">` at the top-right of `.hero-desktop-card` so `.hero-pause-input:checked ~ .hero-desktop-card .term-anim, .hero-pause-input:checked ~ .hero-phone-card .term-anim { animation-play-state: paused; }` freezes both desktop and mobile panes in lockstep with zero JavaScript.
- Gate every animation with `@media (prefers-reduced-motion: reduce)` so reduced-motion users see the completed workspace immediately (`animation: none; opacity: 1; transform: none; clip-path: none;`).

## Step 7: Build Zero-JS Interactive Accordions And Switchers

Use native radio inputs placed as siblings before the content wrapper to power every interactive band without shipping JavaScript:

1. **Band 2 (5-Layer Code Explorer)**: `<input type="radio" name="code-tab">` switches real server-highlighted source files. Keep tab pills compact below `640px` so all 5 stay on one row at `390px`.
2. **Band 3 (Platform Switcher)**: `<input type="radio" name="target-tab">` highlights the active target pill in inverted ink (`background: var(--bento-ink); color: var(--bento-pane)`) and swaps the target preview + copyable dev/build commands.
3. **Band 5 (6-Step Interactive CLI Accordion)**: `<input type="radio" name="dx-step">` expands the selected step's highlighted CLI command on the left and reveals its animated terminal output pane on a `18px` radial dot-grid stage on the right.

## Step 8: Section Cadence Blueprint For Other Apps

Follow this alternating band sequence so no two adjacent bands repeat the same visual shape:

1. **Band 1**: 3-column full-viewport Hero Masthead (Left pitch | Center desktop workspace + dock | Right mobile/companion frame).
2. **Band 2**: Full-bleed Intro + Interactive Code Explorer + 4 real stat counters.
3. **Band 3**: 2-column split (Production proof or core story | Interactive platform/feature switcher).
4. **Band 4**: 3-column compact workflow highlight row (mini terminal/diff visuals + copyable commands).
5. **Band 5**: Full-bleed dark Interactive 6-Step CLI/Scripting Accordion + dot-grid live stage.
6. **Band 6**: 12-column Feature Bento Grid (derived from `resources/data/features.ts`).
7. **Band 7**: 2-column split (Brand gradient deploy/architecture highlight | Modular long-tail pills).
8. **Band 8**: Full-bleed `4x2` minimalist icon Pillar Grid (air and breathing room).
9. **Band 9**: 2-column exploration hubs (Use cases + Comparisons) + Spotlight banner.
10. **Band 10**: 2-column FAQ card (`<details name="...">` synced with `FAQPage` JSON-LD).
11. **Band 11**: Final CTA + newsletter `<SubscribeForm>` card, followed by shared footer and theme toggle.

## Step 9: Browser, Accessibility, And Pre-Flight Verification Checklist

Before shipping in any ecosystem app:

1. **Visual audit across 3 viewports**:
   - Desktop Dark (`1440x900`, `?theme=dark`): verify 3-column hero fit, zero clipped terminal lines, Pause/Play toggle, and scroll-triggered frosted nav (`<= 80px` single-line height).
   - Desktop Light (`1440x900`, `?theme=light`): verify `6px` seams, WCAG AA/AAA button and inline-copy contrast, and cohesive light surfaces.
   - Mobile (`390x844`): verify clean single-column collapse, `scrollWidth <= innerWidth`, single-row code tabs, and accessible mobile menu drawer.
2. **Interactive audit**: click every radio tab, accordion step, FAQ item, copy button, and Play/Pause button; verify 0 console errors and 0 failed network requests.
3. **Automated checks**:
   - Run `./buddy lint` (`pickier`) on all modified `.ts` files.
   - Run all marketing unit tests (`bun test ./tests/unit/marketing-*.test.ts ./tests/unit/subscribe-form.test.ts`).
   - Verify zero em-dashes (`U+2014`) or separator en-dashes (`U+2013`) in any user-visible string.
   - Confirm `prefers-reduced-motion: reduce` disables all animations and reveals the completed hero state cleanly.

---
name: stacks-design-taste
description: Use for visually important Stacks UIs (landing, hero, portfolio, soft/minimalist/brutalist presets) in stx + ts-css.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
argument-hint: "[page, section, or visual brief]"
---

# Stacks Design Taste: Anti-Slop Frontend Skill

Related skills: [stacks-stx](../stacks-stx) (templating, directives, signals, SSR/hydration), `stacks-composables` (full composable reference), [stacks-ts-css](../stacks-ts-css) (utilities, dark mode, theming), `stacks-ui` (Craft native + headless components, Transition). Companions: [stacks-design-soft](../stacks-design-soft), [stacks-design-minimalist](../stacks-design-minimalist), [stacks-design-brutalist](../stacks-design-brutalist), [stacks-redesign](../stacks-redesign), [stacks-design-output](../stacks-design-output).

> Landing pages, portfolios, and redesigns in Stacks. Not dashboards, not data tables, not multi-step product UI (see Section 13).
> Every rule below is **contextual**. None of it fires automatically. First read the brief, then pull only what fits.
> Everything is built with **stx** templates + **ts-css** utilities + **stx composables**. No JSX, no external motion library.

---

## 0. BRIEF INFERENCE (Read the Room Before Anything Else)

Before touching code or tweaking dials, **infer what the user actually wants**. Most LLM design output is bad because the model jumps to a default aesthetic instead of reading the room.

### 0.A Read these signals first
1. **Page kind** - landing (SaaS / consumer / agency / event), portfolio (dev / designer / creative studio), redesign (preserve vs overhaul), editorial / blog.
2. **Vibe words** the user used - "minimalist", "calm", "Linear-style", "Awwwards", "brutalist", "premium consumer", "Apple-y", "playful", "serious B2B", "editorial", "agency-y", "glassy", "dark tech".
3. **Reference signals** - URLs they linked, screenshots they pasted, products they named, brands they're competing with.
4. **Audience** - B2B procurement panel vs. design-conscious consumer vs. recruiter scanning a portfolio. The audience picks the aesthetic, not your taste.
5. **Brand assets that already exist** - logo, color, type, photography. For redesigns, these are starting material, not optional input (see Section 11).
6. **Quiet constraints** - accessibility-first audiences, public-sector, regulated industries, trust-first commerce, kids' products. These constraints OVERRIDE aesthetic preference.

### 0.B Output a one-line "Design Read" before generating
Before any code, state in one line: **"Reading this as: \<page kind> for \<audience>, with a \<vibe> language, leaning toward \<aesthetic family> built on the Stacks stack."**

Example reads:
- *"Reading this as: B2B SaaS landing for technical buyers, with a Linear-style minimalist language, leaning toward ts-css utilities + Geist + restrained CSS motion."*
- *"Reading this as: solo designer portfolio for hiring managers, with an editorial / kinetic-type language, leaning toward ts-css + scroll-driven CSS animation + custom typography."*
- *"Reading this as: redesign of a trust-first service site, leaning toward high-contrast neutral system, accessibility-first, minimal motion."*

### 0.C If the brief is ambiguous, ask one question, do not guess
Ask exactly **one** clarifying question - never a multi-question dump - and only when the design read genuinely diverges. Example: *"Should this feel closer to Linear-clean or Awwwards-experimental?"*

If you can confidently infer from context, **do not ask**. Just declare the design read and proceed.

### 0.D Anti-Default Discipline
Do not default to: AI-purple gradients, centered hero over dark mesh, three equal feature cards, generic glassmorphism on everything, infinite-loop micro-animations everywhere, Inter + slate-900. These are the LLM defaults. Reach past them deliberately based on the design read.

---

## 1. THE THREE DIALS (Core Configuration)

After the design read, set three dials. Every layout, motion, and density decision below is gated by these.

* **`DESIGN_VARIANCE: 8`** - 1 = Perfect Symmetry, 10 = Artsy Chaos
* **`MOTION_INTENSITY: 6`** - 1 = Static, 10 = Cinematic / Physics
* **`VISUAL_DENSITY: 4`** - 1 = Art Gallery / Airy, 10 = Cockpit / Packed Data

**Baseline:** `8 / 6 / 4`. Use these unless the design read overrides them. Do not ask the user to edit this file - overrides happen conversationally.

### 1.A Dial Inference (design read -> dial values)
| Signal | VARIANCE | MOTION | DENSITY |
|---|---|---|---|
| "minimalist / clean / calm / editorial / Linear-style" | 5-6 | 3-4 | 2-3 |
| "premium consumer / Apple-y / luxury / brand" | 7-8 | 5-7 | 3-4 |
| "playful / wild / Dribbble / Awwwards / experimental / agency" | 9-10 | 8-10 | 3-4 |
| "landing page / portfolio / marketing site (default)" | 7-9 | 6-8 | 3-5 |
| "trust-first / public-sector / regulated / accessibility-critical" | 3-4 | 2-3 | 4-5 |
| "redesign - preserve" | match existing | +1 | match existing |
| "redesign - overhaul" | +2 | +2 | match existing |

### 1.B Use-Case Presets
| Use case | VARIANCE | MOTION | DENSITY |
|---|---|---|---|
| Landing (SaaS, mainstream) | 7 | 6 | 4 |
| Landing (Agency / creative) | 9 | 8 | 3 |
| Landing (Premium consumer) | 7 | 6 | 3 |
| Portfolio (Designer / studio) | 8 | 7 | 3 |
| Portfolio (Developer) | 6 | 5 | 4 |
| Editorial / Blog | 6 | 4 | 3 |
| Public-sector service | 3 | 2 | 5 |
| Redesign - preserve | match | match+1 | match |
| Redesign - overhaul | +2 | +2 | match |

### 1.C How the Dials Drive Output
Use these (or user-overridden values) as global variables. Cross-references throughout this document refer to these exact variable names - never invent aliases like `LAYOUT_VARIANCE` or `ANIM_LEVEL`.

---

## 2. BRIEF -> FOUNDATION MAP

Once you have the design read (Section 0) and dials (Section 1), pick the right foundation. Do not invent CSS for things Stacks already ships. Do not pretend an aesthetic trend is an official system.

### 2.A The Stacks foundation (default for every Stacks app)
The React skill's "reach for Fluent / Carbon / Material / shadcn" advice does **not** apply in a Stacks app. Your foundation is always:

| Layer | What to use | Notes |
|---|---|---|
| Components | **Stacks UI** (`@stacksjs/ui/components`) | Typed component exports backed by `@stacksjs/components`; STX tags resolve through the configured component plugin. Native applications use the mobile/desktop bridges and components appropriate to their host. See `stacks-ui`. |
| Styling | **ts-css** utilities | Tailwind-compatible syntax, `dark:` variant, arbitrary values. See [stacks-ts-css](../stacks-ts-css). |
| Icons | **Iconify** `i-{collection}-{name}` | hugeicons default. See Section 3.C. |
| Templating | **stx** SFC | `<script>` / `<template>` / `<style>`. See [stacks-stx](../stacks-stx). |

**Honesty rule (retargeted):** use the real official thing, do not hand-recreate tokens. In Stacks, the real official thing is **Stacks UI + ts-css + Iconify**. Do NOT tell the user to `npm install` Fluent, Carbon, Material, Radix, or shadcn into a Stacks app. Do NOT hand-recreate a component that already exists in Stacks UI.

**One system per project = the Stacks stack.** External design systems are out of scope unless the user explicitly runs a separate non-Stacks frontend.

### 2.B When the brief is an aesthetic, not a system
Aesthetic directions have no package. Build them with **native CSS + ts-css**. Be honest in code comments about what is borrowed inspiration vs. real material.

| Aesthetic | Honest implementation (ts-css + native CSS) |
|---|---|
| Glassmorphism / "frosted glass" | `backdrop-filter`, layered borders, highlight overlays. Provide solid-fill fallback for `prefers-reduced-transparency`. See Appendix C. |
| Bento (Apple-style tile grids) | CSS Grid with mixed cell sizes (`grid grid-cols-*` + row/col spans). No library owns this. |
| Brutalism | Native CSS, monospace, raw borders. See [stacks-design-brutalist](../stacks-design-brutalist). |
| Editorial / magazine | Serif type, asymmetric grid, generous whitespace. No library. |
| Dark tech / hacker | Mono + accent, terminal motifs. No library. |
| Aurora / mesh gradients | SVG or layered radial gradients in a `<style>` block. No library. |
| Kinetic typography | Native CSS animations + CSS scroll-driven animations. No motion library (Section 5). |
| Soft / friendly consumer | Rounded scale, soft shadows. See [stacks-design-soft](../stacks-design-soft). |
| "Apple Liquid Glass" | Apple documents this for Apple platforms only. **There is no official web CSS package.** Web versions are approximations using `backdrop-filter` + layered borders + highlights. Label clearly as approximation (Appendix C). |

---

## 3. DEFAULT ARCHITECTURE & CONVENTIONS

Unless the design read pulls in an aesthetic-specific companion, these are the defaults.

### 3.A Stack
* **Templating:** **stx** SFC files (`.stx`) with three optional blocks: `<script>`, `<template>` (or bare markup), `<style>`. Pages/views in `resources/views/*.stx`, components in `resources/components/*.stx`, layouts in `resources/layouts/*.stx`.
  * **SERVER vs CLIENT split (the stx equivalent of RSC):** put data fetching, DB access, and secrets in `<script server>` (stripped from the client bundle). Put browser-only behavior (motion, pointer, scroll observers) in `<script client>`. A plain `<script>` runs on both. There is **no `'use client'`** directive - the block type IS the boundary.
  * **INTERACTIVITY ISOLATION:** any component that observes scroll, tracks the pointer, or runs CSS-driven motion keeps its interactive logic in a `<script client>` block. Server rendering stays static.
* **Styling:** **ts-css** (Tailwind-compatible utilities). Scoped rules go in the `.stx` `<style>` block; tokens go in CSS custom properties. See [stacks-ts-css](../stacks-ts-css).
* **Motion:** CSS + composables ONLY. Stacks ships no animation library (Section 5). Never import `motion/react`, `framer-motion`, or `gsap`.
* **Fonts:** Stacks `fonts` config plus `<link rel="preconnect">` + stylesheet (or self-hosted `@font-face`) in the layout `.stx` `<head>`, always `font-display: swap`. There is **no `next/font`**. See Section 4.1.

**HARD BANS inside every stx `<script>` block:** never `var`, never `document.*`, never `window.*`. Use signals, composables, and directives instead (an `AGENTS.md` rule, not a preference).

### 3.B State & Reactivity
* Local reactive state uses signals: `state(initial)` (read `count()`, write `count.set(v)` / `count.update(n => n + 1)`), `derived(() => ...)` for computed, `effect(() => ...)` for side effects. Element refs use `useRef('name')`.
* Translation from React if you are porting: `useState` -> `state`, `useMemo` -> `derived`, `useEffect` -> `effect`, `useRef` -> `useRef`.
* **NEVER drive continuous values (mouse position, scroll progress, pointer physics, magnetic hover) through a signal you re-read every frame.** Writing signal state on every pointer or scroll frame re-runs reactive effects and collapses on mobile. Instead write a **CSS custom property** from the composable's subscription callback, such as `useMouse()` (Section 5.D), or let CSS scroll-driven animations do the work with no script at all.

### 3.C Icons
* **Use Iconify utility classes.** stx ships 200K+ Iconify icons as classes: `<i class="i-hugeicons-{name}"></i>`, or any collection `i-{collection}-{name}` (`i-ph-arrow-right`, `i-tabler-check`). Size and color with ts-css: `class="h-6 w-6 text-gray-500 i-hugeicons-book-open"`.
* **Default collection: hugeicons.** Keep **one collection per project**. Standardize stroke weight.
* **NEVER hand-roll SVG icon paths. NEVER `npm install lucide-react` / `@phosphor-icons/*` / any icon package.** The Iconify classes replace all of that. If a glyph is missing, pull it from another Iconify collection - do not draw paths from scratch.

### 3.D Emoji Policy
Discouraged by default in code, markup, and visible text. Replace symbols with Iconify glyphs. **Override:** allow emojis only when the user explicitly asks for a playful / chat-style / social-native vibe, and even then use them sparingly with intent.

### 3.E Responsiveness & Layout Mechanics
* Standardize breakpoints (`sm 640`, `md 768`, `lg 1024`, `xl 1280`, `2xl 1536`).
* Contain page layouts using `max-w-[1400px] mx-auto` or `max-w-7xl`.
* **Viewport Stability:** NEVER use `h-screen` for full-height hero sections. ALWAYS use `min-h-[100dvh]` to prevent layout jumping on mobile (iOS Safari address bar).
* **Grid over Flex-Math:** NEVER use complex flexbox percentage math (`w-[calc(33%-1rem)]`). ALWAYS use CSS Grid (`grid grid-cols-1 md:grid-cols-3 gap-6`).

### 3.F Dependency Verification (mandatory)
Before importing ANY 3rd-party library, check `package.json`. Most of what you need is already in the Stacks stack (Stacks UI, ts-css, Iconify, composables) and needs no install. If you genuinely need a missing package, output the install command first. **Never** assume a library exists.

---

## 6. PERFORMANCE & ACCESSIBILITY GUARDRAILS

### 6.A Hardware Acceleration
* Animate ONLY `transform` and `opacity`. Never animate `top`, `left`, `width`, `height`.
* Use `will-change: transform` sparingly, only on elements that will actually animate.

### 6.B Reduced Motion (mandatory)
* **Any motion above `MOTION_INTENSITY > 3` MUST honor `prefers-reduced-motion`.** This is non-negotiable.
* In CSS: gate animations behind `@media (prefers-reduced-motion: no-preference)`, or provide an override block under `@media (prefers-reduced-motion: reduce)` that disables them (as every skeleton in Section 5 does).
* In script: read `useMediaQuery('(prefers-reduced-motion: reduce)')` and skip the effect when it is true.
* Infinite loops, parallax, scroll-driven pins, and magnetic pointer effects MUST collapse to static / instant under reduced motion.

### 6.C Dark Mode
Mandatory for any consumer-facing page. Section 8 has the rules.

### 6.D Core Web Vitals Targets
* **LCP** < 2.5s. Preload the hero image; do not lazy-load above-the-fold assets.
* **INP** < 200ms. Keep heavy work out of the main render path; put data work in `<script server>`.
* **CLS** < 0.1. Reserve space for images (explicit `width`/`height`), fonts (`display: swap`), and embeds.

### 6.E DOM Cost
* Apply grain / noise filters EXCLUSIVELY to fixed, `pointer-events-none` pseudo-elements (e.g. `fixed inset-0 z-[60] pointer-events-none`). NEVER on scrolling containers - continuous GPU repaints destroy mobile FPS.
* Be aware of bundle size. Lazy-load anything below the fold and heavy.

### 6.F Z-Index Restraint
NEVER spam arbitrary `z-50` or `z-10`. Use z-index strictly for systemic layer contexts (sticky navbars, modals, overlays, grain). Document the z-index scale in a project constants file or the layout `<style>`.

---

## 8. DARK MODE PROTOCOL

Dual-mode by default. Never assume light-only unless the brief is print-emulating editorial.

### 8.A Token Strategy (pick one, stick to it)
* **ts-css `dark:` variant** (default for utility-first projects): every color utility paired with its dark variant (`bg-white dark:bg-zinc-950`, `text-gray-900 dark:text-gray-100`).
* **CSS variables** (for token-driven theming): define semantic tokens (`--surface`, `--surface-elevated`, `--text-primary`, `--accent`) in the layout `<style>` and swap values under `[data-theme="dark"]` or `@media (prefers-color-scheme: dark)`.

### 8.B Do Not Prescribe Specific Colors Here
The brief and brand decide. This skill enforces only:
* **Contrast** - WCAG AA minimum everywhere, AAA target for hero copy.
* **Hierarchy parity** - visual hierarchy that works in light must work in dark. If a CTA pops in light, it pops in dark.
* **Brand fidelity** - primary brand color stays recognisable. Don't desaturate the brand into a dark mode.
* **No pure `#000000` and no pure `#ffffff`** - use off-black (zinc-950, near-black warm gray) and off-white. Pure values kill depth.

### 8.C Default Mode
Respect `prefers-color-scheme` unless the brand insists. Add a manual toggle (`useColorMode()` / `useDark()`) if either mode would lose key brand expression.

### 8.D Test in Both Modes Before Finishing
View the page in both modes during development. Do not ship a page you have only seen in one mode.

---

## 11. REDESIGN PROTOCOL

When the surface already exists, read [references/redesign.md](references/redesign.md) before touching it: detect preserve vs overhaul, audit first, and know what never changes silently (URLs, nav labels, form field names, logo, legal copy). `stacks-redesign` has the full audit workflow.

---

## 12. OUTPUT DISCIPLINE

When you deliver, hand off cleanly. For the full output-format contract (file placement, what to state, how to summarize), see [stacks-design-output](../stacks-design-output).

* Put pages in `resources/views/*.stx`, reusable blocks in `resources/components/*.stx`, shared chrome in `resources/layouts/*.stx`.
* Every block must work standalone: drop it into a page, it renders.
* Every block must pass the Pre-Flight Check (Section 14).
* State the design read (Section 0.B) and the dial values before the code.

---

## 13. OUT OF SCOPE

This skill is NOT for:
* Dashboards / dense product UI / admin panels -> use [stacks-dashboard](../stacks-dashboard) and `stacks-ui`.
* Data tables -> use `stacks-ui` table primitives and [stacks-dashboard](../stacks-dashboard).
* Multi-step forms / wizards -> Craft form components in `stacks-ui`; this skill won't make them better.
* Realtime collab UIs (presence, cursors) -> different problem class.

If the brief is one of the above, **say so explicitly**, point to the right skill, and only apply this skill's marketing-page / landing-page / about-page parts to the surfaces where they apply.

---

## 14. FINAL PRE-FLIGHT CHECK

Not optional. When the UI is built, read [references/preflight.md](references/preflight.md) and run every box. If one cannot be honestly ticked, the page is not done.

---

## Disclosed References

Load each only when the task reaches it. Section numbers are stable across files:

- [Pre-Flight Check](references/preflight.md) - Section 14. Load at the end of every UI task.
- [Redesign Protocol](references/redesign.md) - Section 11. Load when the surface already exists.
- [Directives and Motion Recipes](references/directives-and-motion.md) - Sections 4, 5, 7. Load the part you are building: typography, color, layout and hero rules, motion skeletons, dial definitions.
- [AI Tells and Pattern Vocabulary](references/ai-tells-and-appendices.md) - Sections 9, 10 and the glassmorphism appendix. Load when choosing patterns or writing visible copy.

## Aesthetic Presets and Image Generation Siblings

- Presets: [stacks-design-brutalist](../stacks-design-brutalist/SKILL.md), [stacks-design-minimalist](../stacks-design-minimalist/SKILL.md), [stacks-design-soft](../stacks-design-soft/SKILL.md), [stacks-design-output](../stacks-design-output/SKILL.md), [stacks-design-taste-codex](../stacks-design-taste-codex/SKILL.md)
- Image-only reference generation: [stacks-brandkit](../stacks-brandkit/SKILL.md), [stacks-imagegen-web](../stacks-imagegen-web/SKILL.md), [stacks-imagegen-mobile](../stacks-imagegen-mobile/SKILL.md)

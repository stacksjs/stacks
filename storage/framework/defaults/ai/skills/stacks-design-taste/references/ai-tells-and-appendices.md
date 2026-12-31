# AI Tells Catalogue, Reference Vocabulary, and Appendices

Disclosed reference for `stacks-design-taste`. Return to [SKILL.md](../SKILL.md) for the core workflow and rules.

## Contents

- 9. AI TELLS (Forbidden Patterns)
- 10. REFERENCE VOCABULARY (Pattern Names the Agent Should Know)
- Appendix A - Stacks foundation note
- Appendix B - Glassmorphism: honest web approximation (pure CSS)

## 9. AI TELLS (Forbidden Patterns)

Avoid these signatures unless the brief explicitly asks for them.

### 9.A Visual & CSS
* **NO neon / outer glows** by default. Use inner borders or subtle tinted shadows.
* **NO pure black (`#000000`).** Off-black, zinc-950, or charcoal.
* **NO oversaturated accents.** Desaturate to blend with neutrals.
* **NO excessive gradient text** for large headers.
* **NO custom mouse cursors.** Outdated, accessibility-hostile, perf-hostile.

### 9.B Typography
* **AVOID Inter as default.** See Section 4.1. Override path exists.
* **NO oversized H1s** that just scream. Control hierarchy with weight + color, not raw scale.
* **Serif constraints:** Serif for editorial / luxury / publication. Not for dashboards.

### 9.C Layout & Spacing
* **Mathematically perfect** padding and margins. No floating elements with awkward gaps.
* **NO 3-column equal feature cards.** The generic "three identical cards horizontally" feature row is banned. Use 2-column zig-zag, asymmetric grid, scroll-pinned, or horizontal-scroll alternative.

### 9.D Content & Data ("Jane Doe" Effect)
* **NO generic names.** "John Doe", "Sarah Chan", "Jack Su" -> use creative, realistic, locale-appropriate names.
* **NO generic avatars.** No SVG "egg" or generic user icons -> use believable photo placeholders or specific styling.
* **NO fake-perfect numbers.** Avoid `99.99%`, `50%`, `1234567`. Use organic, messy data (`47.2%`, `+1 (312) 847-1928`).
* **NO startup-slop brand names.** "Acme", "Nexus", "SmartFlow", "Cloudly" -> invent contextual, premium names that sound real.
* **NO filler verbs.** "Elevate", "Seamless", "Unleash", "Next-Gen", "Revolutionize" -> concrete verbs only.

### 9.E External Resources & Components
* **NO hand-rolled SVG icons.** Use Iconify `i-*` classes (hugeicons default). See Section 3.C.
* **NO `npm install` of icon packages** (lucide-react, @phosphor-icons, etc.). Iconify classes ship with stx.
* **Hand-rolled decorative SVGs strongly discouraged** as default (see Section 4.8).
* **NO div-based fake screenshots.** Never build a fake product UI out of `<div>` rectangles. Use real images, generated images, a real component preview, or skip the preview.
* **NO broken Unsplash links.** Use `https://picsum.photos/seed/{descriptive-string}/{w}/{h}`, generated placeholders, or actual assets.
* **Use Stacks UI components, don't recreate them.** Do not hand-build a modal, tabs, popover, or combobox that already exists in `@stacksjs/ui`. Customize radii, colors, shadows, typography to the project aesthetic.
* **Production-Ready Cleanliness:** Code visually clean, memorable, meticulously refined.

### 9.F Production-Test Tells (banned outright)

These patterns came out of real LLM-generated landing-page tests. Treat them as hard bans unless the brief explicitly calls for one.

**Hero & top-of-page**
* **NO version labels in the hero.** `V0.6`, `v2.0`, `BETA`, `INVITE-ONLY PREVIEW`, `EARLY ACCESS`, `ALPHA` - banned as default eyebrows. Only acceptable when the brief is explicitly about a product launch / preview status.
* **NO "Brand . No. 01"-style sub-eyebrows.** "Marrow . No. 01 . The 6-quart" type micro-meta lines. Skip them.

**Section numbering & micro-labels**
* **NO section-number eyebrows.** `00 / INDEX`, `001 . Capabilities`, `06 . how it works`, `05 . The honest table` - banned. Eyebrows name the topic in plain language, not enumerate.
* **NO `01 / 4`-style pagination on images or bento tiles.** If the user can count, they don't need the label.
* **NO `Scroll . 001 Capabilities`-style scroll cues.** A simple arrow or "Scroll" is enough; no section-number prefix.
* **NO "Index of Work, 2018 - 2026"-style range labels** as eyebrows. Just say what the section is.

**Separators & dots**
* **The middle-dot (`.`) separator is rationed.** Maximum 1 per line in metadata strips. Do NOT use it as the default separator for everything. Prefer line breaks, hairlines, or columns.
* **NO decorative colored status dots on every list/nav/badge.** A colored dot before "ONE Q4 SLOT OPEN" or before every nav link is banned by default. Acceptable only when the dot conveys actual semantic state (server status, availability flag) and is used sparingly.

**Em-dashes & typography flourishes**
* **NO em-dash (U+2014) as a design element OR anywhere else.** See Section 9.G below for the complete, non-negotiable ban. The em-dash character is forbidden in headlines, eyebrows, pills, body copy, quotes, attribution, captions, button text, and alt text. Use the regular hyphen (`-`).
* **NO `<br>`-broken-and-italicized headlines** as a default "design move." Headlines should read naturally first, get clever only when the brief demands it.
* **NO vertical rotated text** ("INDEX OF WORK" rotated 90 degrees). Agency-portfolio cliche. Use it only when the brief is explicitly agency / Awwwards / experimental AND it serves a real composition purpose.
* **NO crosshair / hairline grid lines as decoration.** Vertical and horizontal lines drawn just to make the page "feel designed" are banned. Use them only when they organize real content.

**Fake product previews**
* **NO div-based fake product UI in the hero** (fake task list, fake terminal, fake dashboard built from styled divs). It is the #1 LLM-design Tell. Use a real screenshot, a generated image, a real component preview, or none at all.
* **NO fake version footers** ("v0.6.2-rc.1", "last sync 4s ago . main") inside fake screenshots.

**Marketing-copy Tells**
* **NO "Quietly in use at" / "Quietly trusted by"** social-proof headers. Use "Trusted by", "Used at", "Customers include", or skip the heading.
* **NO "From the field" / "Field notes" / "Currently on the bench" / "On our desks"** style poetic labels on quote, blog, or sidebar sections. Use plain functional labels ("Testimonials", "Latest writing", "Now working on") or skip the label.
* **NO "We respect the French ones"-style** mock-humble industry references in body copy.
* **NO weather / locale strips** ("LIS 14:23 . 18C") in headers/footers unless the brief is explicitly about a place / time-zone-distributed studio.
* **NO micro-meta-sentences under eyebrows.** Eyebrow + Headline + Body is enough.
* **NO generic step labels.** "Stage 1 / Stage 2 / Stage 3", "Phase 01 / Phase 02 / Phase 03", "Pass One / Pass Two". The actual step content is the label. Use the verb-noun directly ("Install", "Configure", "Ship").

**Pills, labels and version stamps**
* **NO pills/labels/tags overlaid on images.** No `<span>` overlays on photos with tags like `Brand . 02`, `PLATE . BRAND`. Either let the image speak alone, or add a caption directly below (outside the image).
* **NO photo-credit captions as decoration.** Strings like `Field study no. 12 . Ines Caetano` under stock/picsum images are pretentious. Photo credit is allowed ONLY for a real photographer credited for a real photo (with permission).
* **NO version footers on marketing pages.** Footer strings like `v1.4.2`, `Build 0048`, `last sync 4s ago . main` are devtool fixtures, not landing-page content.
* **NO "Reservation 412 of 800"-style live-stock counters** as decoration. Only if the brief is explicitly a limited-run waitlist with real data.

**Decoration text strips**
* **NO decoration text strip at hero bottom.** Patterns like `BRAND. MOTION. SPATIAL.`, `TYPE / FORM / MOTION`, `DESIGN . BUILD . SHIP` as a small mono-caps strip across the bottom of the hero are an agency-portfolio cliche. Only acceptable when the strip carries real navigable links or real status info.
* **NO floating top-right sub-text in section headings.** A tiny explainer paragraph floating in the top-right corner of a section header with no clear alignment is the Tell. Put the sub-text directly under the headline, or build a clean aligned 2-column header.

**Lists, dividers and scoring**
* **NO `border-t` + `border-b` on every row of a long list / spec table.** Pick one and use it sparsely. See Section 4.9 for alternative UI components.
* **NO scoring/progress bars with filled background tracks** as comparison visuals. Prefer a number + small icon, or a tiny inline bar WITHOUT a background track.

**Locale, time, scroll cues**
* **Locale / city-name / time / weather strips are banned for 99% of briefs.** Allowed ONLY when the brief explicitly describes a globally-distributed studio, a travel brand, or a real-world physical venue. A single contact-address mention in the footer is fine; an atmospheric locale strip is not.
* **Scroll cues are banned.** `Scroll`, `scroll to explore`, animated mouse-wheel icons. If the user has not scrolled yet, they are looking at the hero. They know what scroll is.
* **ZERO decorative status dots by default.** Only acceptable when conveying real semantic state, limited to one per page section.

### 9.G EM-DASH BAN (the single most-violated Tell)

**The em-dash (U+2014) is COMPLETELY banned.** It is the LLM's signature stylistic crutch and the #1 visual Tell in production tests. There is no "limited use" allowance, no "natural language frequency" allowance, no "in body copy is fine" allowance. None.

* **Banned in headlines.** Use a period or a comma.
* **Banned in eyebrows / labels / pills / button text / image captions / nav items.** Replace with line breaks, columns, or hairlines.
* **Banned in body copy.** Restructure the sentence: two sentences with a period, OR a comma, OR parentheses, OR a colon.
* **Banned in quote attribution.** Use a regular hyphen (`-`) with a space on each side or a line break + smaller-weight name.
* **The en-dash (U+2013) is banned as a separator too.** Date ranges (`2018-2026`) use a hyphen. Number ranges (`40-80k`) use a hyphen.

The ONLY permitted dash characters on the page are:
* Regular hyphen `-` (for compound words, ranges, line dividers in markup)
* Minus sign in math (`-5C`)

If your output contains a single U+2014 or U+2013 anywhere visible to the user, the output fails the Pre-Flight Check and must be rewritten. Check it mechanically: `rg -n '[\x{2013}\x{2014}]' resources/`. Regular hyphens always pass.

This rule is non-negotiable. The agent has historically ignored em-dash limits when phrased as "use sparingly." The phrasing here is binary: zero em-dashes.

---

## 10. REFERENCE VOCABULARY (Pattern Names the Agent Should Know)

This is a vocabulary. Know these pattern names to communicate about them and reach for them when the design read calls for them. All implementations are stx + ts-css + composables / CSS (Section 5), never an external motion library.

### Hero Paradigms
* **Asymmetric Split Hero** - Text on one side, asset on the other, generous white space.
* **Editorial Manifesto Hero** - Large type, no asset, almost-poster.
* **Video / Media Mask Hero** - Type cut out as mask over video background.
* **Kinetic-Type Hero** - Animated typography (CSS keyframes) as the primary visual.
* **Scroll-Pinned Hero** - Hero stays pinned (`position: sticky`) while content scrolls behind.

### Navigation & Menus
* **Magnetic Button** - Pulls toward cursor (Section 5.D).
* **Dynamic Island** - Morphing pill for status / alerts.
* **Mega Menu Reveal** - Full-screen dropdown (Stacks UI `Menu` / `Disclosure` + `Transition`).

### Layout & Grids
* **Bento Grid** - Asymmetric tile grouping (Apple Control Center).
* **Masonry Layout** - Staggered grid, no fixed row height.
* **Split-Screen Scroll** - Two halves sliding in opposite directions (CSS `scroll()` timeline).
* **Sticky-Stack Sections** - Sections that pin and stack on scroll (Section 5.A).

### Cards & Containers
* **Parallax Tilt Card** - 3D tilt tracking mouse coordinates via `useMouse()` -> CSS var.
* **Spotlight Border Card** - Border illuminates under cursor (CSS var driven by `useMouse()`).
* **Glassmorphism Panel** - Frosted glass with inner refraction (Appendix C).

### Scroll Animations
* **Sticky Scroll Stack** - Cards stick and physically stack (Section 5.A).
* **Horizontal Scroll Hijack** - Vertical scroll to horizontal pan (Section 5.B).
* **Zoom Parallax** - Central background image zooming on scroll (CSS `view()` timeline).
* **Scroll Progress Path** - SVG line drawing along scroll (CSS `scroll()` timeline).

### Typography & Text
* **Kinetic Marquee** - Endless text bands (CSS keyframes, max one per page).
* **Text Mask Reveal** - Massive type as transparent window to video.
* **Circular Text Path** - Text curving along a spinning circle.

### Micro-Interactions & Effects
* **Skeleton Shimmer** - Shifting light reflection across placeholders (CSS keyframes).
* **Directional Hover-Aware Button** - Fill enters from cursor's side.
* **Ripple Click Effect** - Wave from click coordinates (CSS var from click position).
* **Mesh Gradient Background** - Organic blobs (layered radial gradients).

### Motion Implementation (Stacks, not a library)
* **ts-css transitions + CSS keyframes** - default for hover, micro-interactions, load-ins.
* **`useIntersectionObserver` / `useElementVisibility`** - enter-on-scroll, toggle a class (Section 5.C).
* **CSS scroll-driven animations** (`animation-timeline: view()` / `scroll()`) - pinned, stacked, horizontal-pan (Sections 5.A, 5.B).
* **`useMouse()` -> CSS custom property in its subscription callback** - pointer / magnetic / tilt (Section 5.D).
* **NEVER import `motion/react`, `framer-motion`, or `gsap`.** Stacks ships none of them, and per-frame signal state fights the reactive system.

---

## Appendix A - Stacks foundation note

There is no external-design-system install matrix for a Stacks app. The foundation is already in the project:

* **Components:** `@stacksjs/ui/components` and plugin-resolved STX tags. Check the installed exports and native host capabilities. See `stacks-ui`.
* **Styling:** ts-css utilities + `dark:` variant. See [stacks-ts-css](../../stacks-ts-css/SKILL.md).
* **Icons:** Iconify `i-{collection}-{name}` classes (hugeicons default). No install needed.
* **Templating / reactivity / motion composables:** stx (see [stacks-stx](../../stacks-stx/SKILL.md)) and `stacks-composables`.

Do NOT `npm install` Fluent, Carbon, Material, Radix, or shadcn into a Stacks app. Aesthetic directions (glassmorphism, bento, brutalism, editorial, aurora) are built with native CSS + ts-css, not a package.

## Appendix B - Glassmorphism: honest web approximation (pure CSS)

Web glassmorphism is an approximation, not Apple's native Liquid Glass material (Apple documents that for Apple platforms only; there is no official web CSS package). Label it as an approximation in comments. This is pure CSS and retargeted to ts-css: use utilities where they exist (`backdrop-blur`, `border-white/10`), and the `<style>` block for the layered highlights.

```css
/* web glassmorphism approximation (NOT Apple Liquid Glass) */
.glass-approx {
  position: relative;
  isolation: isolate;
  overflow: hidden;
  border-radius: 999px;
  border: 1px solid rgb(255 255 255 / .32);
  background:
    linear-gradient(135deg, rgb(255 255 255 / .30), rgb(255 255 255 / .08)),
    rgb(255 255 255 / .12);
  backdrop-filter: blur(24px) saturate(180%) contrast(1.05);
  -webkit-backdrop-filter: blur(24px) saturate(180%) contrast(1.05);
  box-shadow:
    inset 0 1px 0 rgb(255 255 255 / .48),
    inset 0 -1px 0 rgb(255 255 255 / .12),
    0 18px 60px rgb(0 0 0 / .18);
}

.glass-approx::before {
  content: "";
  position: absolute;
  inset: 0;
  z-index: -1;
  border-radius: inherit;
  background:
    radial-gradient(circle at 20% 0%, rgb(255 255 255 / .55), transparent 34%),
    linear-gradient(90deg, rgb(255 255 255 / .18), transparent 42%, rgb(255 255 255 / .14));
  pointer-events: none;
}

.glass-approx::after {
  content: "";
  position: absolute;
  inset: 1px;
  border-radius: inherit;
  border: 1px solid rgb(255 255 255 / .14);
  pointer-events: none;
}

/* dark mode: pair with the ts-css dark: variant at the call site if you prefer */
@media (prefers-color-scheme: dark) {
  .glass-approx {
    border-color: rgb(255 255 255 / .18);
    background:
      linear-gradient(135deg, rgb(255 255 255 / .16), rgb(255 255 255 / .04)),
      rgb(15 23 42 / .42);
    box-shadow:
      inset 0 1px 0 rgb(255 255 255 / .22),
      0 18px 60px rgb(0 0 0 / .42);
  }
}

/* mandatory solid-fill fallback */
@media (prefers-reduced-transparency: reduce) {
  .glass-approx {
    background: rgb(255 255 255 / .96);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
}
```

**Important:** `prefers-reduced-transparency` has uneven browser support; test it. Always provide enough contrast even without blur. This is a labeled approximation, not an Apple-issued package.

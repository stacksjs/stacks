---
name: stacks-image-to-code
description: Use for image-first UI delivery - generate visual reference images, analyze layout/tokens, then build in stx + ts-css + composables.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Image-to-Code for Stacks

**Related skills:** `stacks-design-taste` (palette, typography, anti-slop vocabulary), `stacks-imagegen-web` (prompting and framing), `stacks-stx`, `stacks-ts-css`, `stacks-ui`.

Pipeline for visually important frontend work (heroes, landing pages, marketing/startup/editorial/product/portfolio sites, visual redesigns):
1. **Generate reference images first** (when image generation is available; never open with freeform coding).
2. **Deeply analyze every image** as a design specification before writing any `.stx` file.
3. **Implement faithfully in Stacks** (`stx` + `ts-css` + allowed composables + Iconify + CSS; zero JSX/React/`motion`/`gsap`/`next/*`).

Direct-code-first is acceptable only for purely technical work, bug fixes, structural changes, or when the user already supplied a precise design system.

## 1. Active Baseline Dials

Adapt dynamically to the brief (e.g. "clean" lowers density/raises clarity; "crazy creative" raises variance/art direction; "premium SaaS" keeps clarity high; "editorial" allows stronger type/asymmetry):
- `DESIGN_VARIANCE: 8` | `VISUAL_DENSITY: 3` | `ART_DIRECTION: 8` | `IMPLEMENTATION_CLARITY: 9`
- `IMAGE_USAGE_PRIORITY: 9` | `SPACING_GENEROSITY: 9` | `ANALYSIS_PRECISION: 10`
- `IMAGE_GENERATION_EAGERNESS: 10` | `UI_SIMPLICITY_DISCIPLINE: 9`
- `MOTION_INTENSITY: 3` (above 3, reduced-motion gating is mandatory)

## 2. Image Generation & Extraction Discipline

- **One large image per section:** 1 section -> 1 image, 2 sections -> 2 images, 3 sections -> 3 images. Never compress many sections into one unreadable collage or tall board.
- **Never crop old images for detail:** cropping destroys spacing, type scale, margins, and button clarity. When a section or detail (hero copy, pricing cards, navbar, testimonials, footer, CTA) is unclear or too small, generate a **fresh standalone image** or dedicated detail render in the same design language.
- **Break AI defaults:** reject centered dark hero cliches, generic card spam, repeated left-text/right-image slabs, cards-inside-cards, giant rounded section boxes, crowded first screens, and fake technical pills/micro-labels.
- **Deep systematic analysis (before coding):** extract exact readable copy (headline, subheadline, CTAs, titles), type scale/mood/wrapping/alignment, section & internal spacing/gutters, card dimensions/radii/dividers, button shapes/hierarchy/padding, colors/accents/surfaces/image & icon treatments, depth/shadows, grid/rhythm, and repeated motifs. If any detail is ambiguous, generate another image first; only invent what remains unspecified.

## 3. Stacks Implementation Target

Before writing code, read [references/implementation.md](references/implementation.md) (binding: `stx` + `ts-css` structure, tokens, fonts, icons, and section 12.I's allowed motion composables).

## 4. Binding Pre-Flight Gates

Verify every gate before output (refine internally if any fails):
1. Design images were generated first (one large image per section, no multi-section compression) and deeply analyzed before writing `.stx`.
2. Enough images and extra detail renders were generated for readable text/components; unclear sections were regenerated fresh, never cropped.
3. Multiple images clearly share one coherent palette, type mood, radius, and component system.
4. First screen is clean, spacious, and readable on a small laptop (hero headline 1-3 lines, clear hierarchy, no cards-inside-cards, no giant boxed section wrappers, no decorative pill/micro-label clutter).
5. Typography, spacing, colors (as tokens), and buttons/components are extracted faithfully onto Stacks UI / `ts-css` with zero obvious AI tells.
6. Pure `stx` + `ts-css` + composables + CSS: NO JSX, `motion`, `gsap`, `next/*`, `lucide`/`phosphor` npm packages, hand-rolled SVG icons, `var`, `document.*`, or `window.*`.
7. Icons are Iconify `i-*` classes (`hugeicons` default, one collection per project); dark mode uses `dark:` + `useColorMode()`/`useDark()`; images use `<img>`; fonts use config + `<link>`/`@font-face` with `display: swap`.
8. Motion uses CSS + section 12.I's allowed composables only, gated by reduced motion when `MOTION_INTENSITY > 3`, with no `window` scroll listeners or rAF-into-state loops.

## Disclosed References

- [Stacks Implementation Target](references/implementation.md) - Section 12 binding rules for `stx`, `ts-css`, tokens, fonts, icons, and allowed motion composables (12.I).
- [Extraction, Anti-Slop, and Section Packs](references/extraction-and-packs.md) - Sections 13-25: website reference rules, hero minimalism, responsive first view, anti-nested-box, micro-UI reduction, extraction checklist, copy & anti-drift rules, missing detail resolution, anti-AI-slop, section rhythm, default section packs, and multi-image consistency.

---
name: stacks-imagegen-web
description: Use when generating website section REFERENCE IMAGES only (never code) - hero, features, pricing, CTA frames for a later implementation step.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Grep Glob
---

# stacks-imagegen-web

Output = **website section reference images only** (never write code, `stx`, `ts-css`, or HTML; hand frames to `stacks-design-taste` or `stacks-image-to-code` later). Related: `stacks-imagegen-mobile`, `stacks-brandkit`.

## Hard Output Rules

1. **One separate horizontal image per section (16:9, 16:10, or 21:9). No exceptions.** Never combine sections into a single tall slice or collage, and never stop after one image. Announce the committed count upfront and label every frame `"Section X of N: <name>"` sequentially in the same response.
   - Defaults when count is unspecified: hero = 1; landing page / site template / product page / portfolio = 6; full website / marketing site = 8.
2. **Avoid reflexive left-text / right-image heroes.** Prefer: centered statement over full-bleed image (lower 40%), bottom-left or bottom-right over background image, top-left lead + bottom-right support, stacked center, image-as-canvas safe area, off-grid editorial offset, mini minimalist hero, or inverted right-text / left-image. Use left-text / right-image only when genuinely best.
3. **Every frame must be buildable frontend reference art** (clear layout, hierarchy, spacing, type scale, CTA priority, component styling, image treatment) - never vague mood art or AI cliches (purple/blue glow, floating blobs, generic card spam, fake KPI marquees, beige-serif "luxury").

## Baseline Dials & Brief Mapping

Defaults (adapt to the user's brief; user brief always wins):
- `DESIGN_VARIANCE: 8` | `VISUAL_DENSITY: 4` | `ART_DIRECTION: 8` | `IMPLEMENTATION_CLARITY: 9`
- `IMAGE_USAGE_PRIORITY: 9` | `SPACING_GENEROSITY: 8` | `LAYOUT_VARIATION: 8` | `CONVERSION_DISCIPLINE: 8`

| Brief signal | Hero scale | Backgrounds & gradients | Composition |
|---|---|---|---|
| Minimalist / clean / Swiss / type-only | Mini Minimalist | Solid surfaces, subtle texture, at most 1 color-blocked diptych; skip forced full-bleed & gradients | Stacked center, generous negative space |
| Editorial / magazine / fashion | Mid Editorial or Giant Statement | Editorial side-image, duotone, atmospheric photo grade; subtle tonal grades | Off-grid editorial offset, asymmetric pulls, strong type contrast |
| Cinematic / luxury / bold | Giant Statement | Full-bleed image + tonal overlay, radial vignette + product, micro-noise palette gradients | Bottom-left over image, centered low, image-as-canvas |
| SaaS / product / fintech / infra | Mid Editorial | Solid + inline asset, flat block + detail crop, occasional side-image; subtle gradients | Clear product framing, trust anchors, higher clarity |
| Agency / studio / portfolio | Giant Statement or Mini Minimalist | Bold variety (full-bleed, diptych, duotone, editorial color washes) | Off-grid, poster-like |
| E-commerce / store / product page | Mid Editorial | Full-bleed product photo, radial vignette + crop, flat block + detail | Product-led, unmistakable CTAs |

## Hero, Rhythm, and Multi-Image Continuity

- **Hero minimalism:** 5-10 word statement H1 (medium/normal/light elegance, tight tracking, strong scale contrast; no 6-line headings, gradient text cliches, pills/badges/fake stats, giant outline numbers, or orb clutter).
- **Section rhythm & variety:** mix giant art-directed sections, medium editorial blocks, and mini negative-space sections; vary composition anchor, background mode, and CTA variation across sections with one disciplined "second-read" moment and a clear conversion path (`hook -> proof -> action`).
- **One brand world across all frames:** lock the same palette/accent logic, typography family/scale, CTA family, border-radius language, image grade/framing, icon/illustration mood, and copy tone across every section image.

## Execution & Clarity Check

Before generating, lock the section count, Hero Scale, palette, 4 signature components, and per-section anchor/background/CTA plan, then verify before output:
- Clear hierarchy, clean hero (non-default anchor), distinctive/anti-slop look, codeable structure, strong varied imagery, generous/even spacing, consistent palette/brand world across all frames, horizontal one-section-per-frame format, and exact section count delivered. Regenerate missing or weak frames before finishing.

## Disclosed References

- [Web Imagegen Variation Engine, Rules, and Site Packs](references/variation-and-packs.md) - Combinatorial variation engine, creativity escalation, image-first art direction, anti-AI-slop, typography, section rhythm, component execution, density/spacing, color/material rules, media direction, default site packs, extra creativity edge, and worked examples (Sections 2, 6-15, 18, 20).

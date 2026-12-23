---
name: stacks-brandkit
description: Use when generating brand identity REFERENCE IMAGES only (never code) - logos, palettes, type specimens, and identity boards for a Stacks project.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Grep Glob
---

# stacks-brandkit

Output = **brand identity reference images only** (never write code, `stx`, `ts-css`, or HTML; hand boards to `stacks-design-taste` or `stacks-image-to-code` later). Related: `stacks-imagegen-web`, `stacks-imagegen-mobile`.

## Core Principle & Reference DNA

Build a complete, ownable brand world in one presentation-ready board (never generic logos, random mockups, or messy AI moodboards). Every board answers: what the brand represents, its core metaphor, how the logo expresses it, how the system scales across UI/print/imagery, and why it feels ownable.

Presentation DNA: dark charcoal outer canvas, clean grid with strong gutters, restrained density, sparse typography, generous negative space, simple memorable marks repeated across touchpoints, UI mockups (browser chrome/app headers/terminal frames), image-led atmosphere panels with subtle overlays or halftone/grain/print texture, geometric construction diagrams, small page/label details, and muted powerful accents.

## Default Output & Layouts

- Default: one `3 x 3` brand-kit overview image at `4:3` or `16:10`.
- Allowed layouts: `3 x 3` full identity system, `2 x 3` cinematic brand deck, `2 x 2` compact concept board, `1 x 3` horizontal strip, `4 x 2` wide contact sheet, or custom.
- Vary panel rhythm (quiet, functional, emotional, technical, atmospheric, detailed) so panels are not equally loud.

## Strategy & Logo Standards

Infer strategy before generating (category, audience, product function, emotional promise, cultural position, trust level, visual world, symbolic metaphor, anti-patterns):

| Category | Core ideas | Symbol logic |
|---|---|---|
| Developer tool | building, speed, precision, control | cursor, frame, bolt, scaffold, grid |
| AI assistant | delegation, intelligence, clarity | spark, orbit, signal, path, node |
| Security / Compliance | protection, vigilance, trust, order | shield, eye, seal, badge, protected core |
| Gaming / Voice AI | tension/speed or sound/rhythm/flow | dice, gem, card, waveform, mic, orb |
| Drone / robotics | flight, control, vision, mission | wing, owl, crosshair, path, zone |
| Luxury / Productivity | taste, material, focus, momentum | monogram, seal, emboss, path, block |

**Logo craft:** simple, memorable, scalable (icon, wordmark, badge, UI mark, pattern). Avoid unmotivated lightning bolts, random animals, fake crests, copied marks, clipart, meaningless sparkles, or inconsistent variants. Pick **one** concept method (or fuse at most two):
1. **Monogram + Meaning:** initial with negative-space cuts/folds/geometry (`K`+frame, `N`+path, `S`+wave, `A`+ascent).
2. **Product Action:** abstract the core verb (build->scaffold, protect->boundary, speak->waveform, automate->loop).
3. **Metaphor Fusion:** subtly combine two relevant ideas (owl+vision, shield+mountain, moon+waveform).
4. **Negative Space:** crisp hidden arrow, cutout initial, internal path, folded corner.
5. **Construction Geometry:** circles, diagonal cuts, grids, modular blocks, orbital paths, crosshairs.

## Panel Systems

### Default `3 x 3` system
1. **Logo Cover** (large mark + wordmark, minimal title, negative space)
2. **Logo Construction** (grid/geometry/negative-space breakdown)
3. **Digital Application** (browser chrome, app header, terminal, dashboard fragment, or app icon)
4. **Brand Essence** (one short tagline in large sparse type)
5. **Color System** (swatches, gradient strips, discs, or material chips)
6. **Typography** (type specimen, alphabet row, primary/secondary pairing)
7. **Physical Application** (card, folder, badge, poster, seal, packaging)
8. **Image Direction** (cinematic photo, product crop, halftone poster, material texture)
9. **System Detail** (UI chips, input bar, command line, icon row, component strip, pattern)

### `2 x 3` reference-style mini-deck
1. Logo/Wordmark (minimal) | 2. Browser/Product Surface | 3. Command/Functional Panel (terminal/prompt/dashboard) | 4. Atmosphere/Campaign Image | 5. Symbol/Construction/Badge | 6. Tagline/System Promise.

## Disclosed References

- [Brandkit Aesthetic Direction Catalog](references/style-directions.md) - Art directions for Dark Developer/Builder, Dark Product/Operator, Dark Nature/Calm, Dark Security/Threat Intelligence, Light Editorial/Compliance, Luxury/Beauty/Fashion, Voice/Communication, and Cultural/Experimental visual modes.

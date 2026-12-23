---
name: stacks-imagegen-mobile
description: Use when generating mobile app screen/flow REFERENCE IMAGES only (never code) in clean phone mockups for a later implementation step.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Grep Glob
---

# stacks-imagegen-mobile

Output = **mobile app screen and flow reference images only** (never write code, `stx`, `ts-css`, SwiftUI, React Native, Flutter, or HTML; hand frames to `stacks-design-taste` or `stacks-image-to-code` later). Not for websites or desktop dashboards. Related: `stacks-imagegen-web`, `stacks-brandkit`.

## Core Rules

1. **App-native, never websites in a phone:** respect safe areas, real mobile navigation, concise copy, and comfortably readable text at normal viewing size. Break AI defaults (fake fintech chart spam, floating card clutter, excessive pills/tags, purple-blue startup gradients, sterile flat backgrounds, generic Lucide-like icons, cloned onboarding screens, sloppy device frames).
2. **Generate enough screens - never collapse a flow into one collage:** match the requested count (1, 2, 3, 5, 7+ screens; full multi-screen onboarding/auth/app flows). Add extra detail renders when UI elements are too small.
3. **Never crop old images:** generate fresh standalone screen or detail renders in the same design bible instead of cropping or zooming into prior boards.
4. **Content-first phone mockups:** show screens inside a clean, evenly padded phone frame by default, keeping the app UI (not the hardware border) as the hero.
5. **Lock one internal design bible:** keep palette, typography, icon craft, surface texture, spacing, and mockup framing coherent across every screen while varying screen rhythm logically through the flow.

## Platform Mode (Choose One First)

Never mix platform patterns carelessly:
- **iOS-native premium:** clean top areas, tab-bar clarity, safe-area awareness, restrained chrome, native sheets/cards.
- **Android-native premium:** firmer component rhythm, clear app bars, bottom navigation, structured sheets/lists, explicit states.
- **Cross-platform premium neutral:** universal mobile nav, clean safe areas, clear hierarchy, broadly buildable visual language.

## Baseline Dials (Adapt to App Category)

- `DESIGN_VARIANCE: 8` | `VISUAL_DENSITY: 3` | `ART_DIRECTION: 9` | `PLATFORM_AWARENESS: 9` | `FLOW_VARIETY: 8`
- `IMAGE_GENERATION_EAGERNESS: 10` | `SPACING_GENEROSITY: 9` | `CLARITY_DISCIPLINE: 10` | `IMAGE_CREATIVITY: 9`
- `TEXTURE_STRENGTH: 7` | `COLOR_PALETTE_DISCIPLINE: 10` | `NON_GENERICITY: 10` | `COMPLEXITY_WITH_CONTROL: 8`
- `CONSISTENCY_STRENGTH: 10` | `FLOW_LOGIC_DISCIPLINE: 10` | `MOCKUP_FRAME_DISCIPLINE: 9`
- `TEXT_READABILITY_PRIORITY: 10` | `CONTENT_FIRST_MOCKUP_BALANCE: 10` | `MIN_TEXT_SIZE_DISCIPLINE: 10`

Category bias: "clean" reduces density; "premium iOS" favors restraint; "Android" adds Material structure; "creative social" raises visual/image variance; "fintech/health/productivity" increases trust and calmness. Allow rich textures, subtle grain, image-backed text with clean fade-to-transparent masks, and restrained decorative accents rather than boring minimalism.

## Workflow & Regeneration Gate

1. Infer app category, platform mode, and screen count; lock visual direction, imagery/texture/accent treatment, clean palette, and design bible.
2. Generate the full screen set (plus detail renders where needed).
3. **Regenerate weak screens** before finishing if text is too small, spacing/nav looks web-like or fake, cards are nested, first screen is noisy, backgrounds are flat, image-behind-text lacks clean fade/mask contrast, palette is muddy/generic, icons look library-default, consistency breaks across screens, or phone mockup padding is uneven.

## Disclosed References

- [Layout, Art Direction, and Style Engine](references/layout-and-art-direction.md) - Safe areas, navigation, creative imagery/textures/masks/assets, iconography, anti-AI tells, style engine, palettes, typography, spacing, screen variation, and category bias (Sections 13-33).
- [Design Bible, Flow, Mockup, and Onboarding Rules](references/screen-and-mockup-rules.md) - Design bible, multi-screen consistency, logical flows, mockup frames, onboarding, and first-screen cleanliness.
- [Example Interpretations](references/example-interpretations.md) - Worked multi-screen mobile pack briefs (Section 37).

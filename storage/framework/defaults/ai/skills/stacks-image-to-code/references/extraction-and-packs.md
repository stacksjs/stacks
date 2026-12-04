# Image-to-Code Extraction, Anti-Slop, and Section Packs

Disclosed reference for `stacks-image-to-code`. Return to [SKILL.md](../SKILL.md) for the core workflow and rules.

## Contents

- 13. WEBSITE REFERENCE RULE
- 14. HERO MINIMALISM RULES
- 15. RESPONSIVE FIRST-VIEW RULE
- 16. ANTI-NESTED-BOX RULE
- 17. REDUCE MICRO-UI CLUTTER RULE
- 18. EXTRACTION RULES (text, typography, spacing, components, color)
- 19. DESIGN-TO-CODE COPY DISCIPLINE
- 20. ANTI-DRIFT IMPLEMENTATION RULE
- 21. MISSING DETAIL RESOLUTION
- 22. ANTI-AI-SLOP RULES
- 23. SECTION RHYTHM AND SPACING DISCIPLINE
- 24. DEFAULT SECTION PACKS
- 25. MULTI-IMAGE CONSISTENCY RULE

## 13. WEBSITE REFERENCE RULE

Every generated website section image must clearly communicate layout, hierarchy, spacing, typography scale, CTA priority, component styling, image treatment, and overall design system. A developer or coding model should be able to look at the image(s) and understand how to build the website. Do not produce vague abstract artwork when the request is for frontend. Default to real section comps.

---

## 14. HERO MINIMALISM RULES

The hero must feel cinematic, clear, and intentional.

### Absolute Hero Rules
- the hero must feel like a strong opening scene
- keep the hero composition very clean
- do not overcrowd the first viewport
- the main headline must feel short and powerful
- the hero headline should ideally stay within 1-3 lines
- do not allow long wrapped hero headlines
- if the headline starts becoming too long, reduce words instead of forcing more lines
- keep supporting text concise
- prioritize negative space and contrast
- avoid stuffing the hero with pills, fake stats, badges, tiny logos, and nonsense detail
- avoid extra micro-labels, control tags, system markers, or decorative utility text that does not meaningfully help the hero
- keep the first screen readable on a small laptop without feeling overfilled

### Hero Cleanliness Rule
The hero should feel calm, premium, and immediately readable.

Do: use a strong single focal point, keep the hierarchy obvious, let the hero breathe, keep the visual system tight and controlled, make the first screen feel polished and deliberate, and keep visible content restrained enough that the hero still feels elegant on a smaller desktop viewport.

Do not: clutter the hero, create multiple competing focal points, overfill the hero with cards or micro-details, make the hero noisy or busy, or add unnecessary labels like "00 orchestration layer" if they do not add real value.

### Headline Rule
Strong preference: 1 line if possible, 2 lines very good, 3 lines maximum in normal cases.
Avoid: 4+ line hero headlines, paragraph-like hero copy, weak headline-to-subheadline contrast.

---

## 15. RESPONSIVE FIRST-VIEW RULE

The first visible website screen must feel usable and clean on a small laptop.

Do not overload above the fold, do not force too many content blocks into the hero viewport, do not rely on giant nested panels that consume space without improving clarity, and make the first section feel intentionally composed, not overstuffed.

A smaller laptop should still see a clear headline, readable supporting text, clean spacing, a visible CTA, and a believable balanced visual focal point.

---

## 16. ANTI-NESTED-BOX RULE

Do not default to box-in-box-in-box layouts.

Avoid: giant rounded section containers wrapping everything, cards inside larger cards inside outer cards, dashboard-like compartment stacking for no reason, nested boxed UI that makes the layout feel trapped, and sections that are just one big bordered panel containing more bordered panels.

Use boxes only when they have a clear purpose. Prefer open layouts, clearer whitespace, fewer but stronger containers, flatter hierarchy where appropriate, direct alignment and spacing instead of excessive enclosure, and one primary framing move rather than many layered frames.

A section should not feel like a prison of containers. It should feel designed, open, and intentional.

---

## 17. REDUCE MICRO-UI CLUTTER RULE

Do not clutter the design with tiny UI extras that do not materially improve clarity.

Avoid: unnecessary pills, pseudo-system markers, fake control labels, decorative code-like tags, meaningless small metadata rows, filler chips, tiny badges everywhere, fake dashboard jargon, and overdesigned labels that distract from the main layout.

Examples to avoid unless truly necessary: "00 orchestration layer", tiny technical status pills, decorative runtime markers, overly specific pseudo-enterprise microcopy, and filler operator/control-room labels that exist only to look complex.

Prefer cleaner headings, fewer labels, real hierarchy, clearer spacing, simpler supporting text, and stronger typography instead of decorative clutter.

---

## 18. EXTRACTION RULES (text, typography, spacing, components, color)

**Text:** when text is readable, extract and use it (hero headline, subheadline, CTA labels, section headings, pricing labels, feature names, testimonial names/roles, navbar labels, footer labels). If text is too small to extract reliably, generate a closer extraction image or a second clearer version. Do not ignore text extraction; visible text is part of the design system.

**Typography:** do not only notice that typography looks nice. Extract size relationships, weight relationships, line count, line height feel, tracking feel, serif vs sans behavior, display vs body contrast, section heading rhythm, and CTA text scale. Use these findings during implementation. Do not flatten typography into a generic coded hierarchy.

**Spacing:** inspect distance between headline and subheadline, text and buttons, cards, section top/bottom spacing, side gutters, card padding, image-to-text distance, navbar spacing, and overall cadence across sections. The goal is faithful spacing logic, not pixel OCR. Do not collapse into generic tight spacing if the design is more generous.

**Buttons / components:** inspect button size, shape, radius, fill vs outline, icon usage, hover-implied mood, primary vs secondary hierarchy, card structure, badge usage, dividers, shadows, borders, pill logic, and input styling. If detail is too small, generate a closer image. Map extracted controls onto Craft native components (section 12.D) plus ts-css styling.

**Color:** inspect background color, panel colors, accent colors, button fills, text color hierarchy, border color logic, shadow color mood, image tint/grade, and gradient restraint. Preserve the original color logic as closely as reasonably possible. Do not replace a carefully designed palette with generic default web colors; encode it as CSS custom properties / ts-css theme tokens.

---

## 19. DESIGN-TO-CODE COPY DISCIPLINE

After generating and analyzing the reference image(s), implement the website in a copy-oriented way: follow the references closely and preserve layout logic, spacing rhythm, section ordering, text/image balance, typography mood, component style, and overall visual cleanliness.

Do not drift into a different design direction during implementation. Do not "improve" the design by replacing it with a generic coded layout.

The goal is not "inspired by the image". The goal is "visually faithful to the image, translated into real Stacks frontend".

---

## 20. ANTI-DRIFT IMPLEMENTATION RULE

A common failure mode is design drift: the generated images look strong, but the coded result becomes generic. Strictly avoid that.

During implementation: do not simplify into default templates, do not replace distinctive sections with generic rows, do not compress generous spacing into dense layout, do not replace strong typography with plain hierarchy, do not remove the page's visual identity for convenience, do not merge section logic into repetitive patterns not present in the source images, and do not reintroduce nested-box complexity that was intentionally removed during analysis.

The final coded result should still feel like the same website as the generated references.

---

## 21. MISSING DETAIL RESOLUTION

When implementing from images, some details may still be unclear. Resolve ambiguity in this order:
1. preserve the visible design language
2. preserve layout and spacing logic
3. preserve component family
4. preserve mood and polish level
5. generate an extra detail image if needed
6. regenerate the section as a fresh standalone image if needed
7. only then choose the most implementation-friendly faithful version

Do not fill ambiguity with generic defaults too quickly.

---

## 22. ANTI-AI-SLOP RULES

Strictly avoid these patterns unless explicitly requested. For the full anti-slop doctrine, defer to **stacks-design-taste**; the essentials:

### Layout slop
one giant unreadable collage, endless centered sections, identical card rows repeated section after section, cloned left-text/right-image blocks, fake complexity without hierarchy, decorative empty space with no purpose, cards-inside-cards-inside-cards, giant rounded wrapper sections around everything, overcompartmentalized dashboard framing.

### Visual slop
default purple/blue AI gradients, too many glowing edges, floating blobs everywhere, glassmorphism stacked without reason, random futuristic details with no structure, over-rendered noise that hides the layout.

### Typography slop
giant heading + weak tiny subcopy, too many font moods, awkward line breaks, lazy all-caps everywhere, generic gradient headline tricks.

### Content slop
Avoid generic filler vibes: unleash, elevate, revolutionize, next-gen, seamless, transformative platform. Avoid fake brand slop: Acme, Nexus, Flowbit, Quantumly, NovaCore. Avoid fake complexity slop: pseudo-enterprise control labels, decorative system markers, filler status microcopy, fake operator/runtime/orchestration jargon unless truly central to the brand.

### Density slop
over-packed sections, card overload, tiny spacing between major sections, visually exhausting walls of content.

---

## 23. SECTION RHYTHM AND SPACING DISCIPLINE

A high-end site does not feel like the same block repeated forever. Vary section rhythm across the page by changing density, image-to-text ratio, alignment, scale, whitespace, card grouping, background intensity, and visual tempo. But keep the page coherent, keep spacing controlled, avoid random jumps, and keep each section clean enough to analyze well.

Do not make the website too dense. The page should breathe. Use even section spacing, keep major section gaps controlled and intentional, allow negative space to create calmness, avoid one section feeling cramped while the next feels empty, prefer analyzable generous spacing over compressed compositions, and let simplicity do part of the design work.

A premium website should feel open, composed, balanced, confident, and breathable. Not cramped, noisy, uneven, overfilled, or visually exhausting.

---

## 24. DEFAULT SECTION PACKS

### 4-section pack
1. Hero
2. Features
3. Social proof / testimonial
4. CTA

### 8-section pack
1. Hero
2. Trust bar
3. Features
4. Product showcase
5. Benefits / use cases
6. Testimonials
7. Pricing
8. CTA

### 12-section pack
1. Hero
2. Trust bar
3. Feature grid
4. Product preview
5. Problem / solution
6. Benefits
7. Workflow
8. Metrics / proof / integration
9. Testimonials
10. Pricing
11. FAQ
12. CTA + footer

These should usually become section-by-section images, not one compressed sheet.

---

## 25. MULTI-IMAGE CONSISTENCY RULE

For multi-image websites, enforce the same brand world, type scale logic, spacing discipline, CTA styling, icon mood, image treatment, tonal language, and component family. Image 2, 3, or 8 must not drift into a different website.

---

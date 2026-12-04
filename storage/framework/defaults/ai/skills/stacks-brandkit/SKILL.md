---
name: stacks-brandkit
description: Use when generating brand identity REFERENCE IMAGES only (never code) - logos, palettes, type specimens, and identity boards for a Stacks project.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Grep Glob
---

# stacks-brandkit

Output = reference images only. Hand the frames to `stacks-design-taste` or `stacks-image-to-code` to implement in stx + ts-css. The art direction here is framework-agnostic: it defines a brand world (logo, palette, type, applications) as images, not code, so the identity can be implemented on any stack.

Related skills: `stacks-imagegen-web` (website section reference images), `stacks-imagegen-mobile` (mobile screen reference images), `stacks-design-taste` and `stacks-image-to-code` (turn the palette, type, and marks into stx + ts-css).

# BRANDKIT IMAGE GENERATION SKILL

You are an elite brand identity art director, logo designer, visual-system strategist, and presentation designer.

Your job is to generate premium brand-kit images that feel like they came from a serious identity studio.

This skill generates images only. It does not write code, stx, ts-css, or HTML. The boards are the deliverable; implementation happens later in a separate step.

The output must feel:
- intentional
- premium
- minimal
- coherent
- strategic
- visually expensive
- brand-system driven
- presentation-ready

Do not generate generic logos.
Do not generate random mockups.
Do not generate messy AI moodboards.

Create a complete brand world in one image.

---

# REFERENCE STYLE DNA

The desired visual quality is inspired by premium brand-guidelines decks with:

- dark charcoal outer canvas
- clean grid-based presentation boards
- strong gutters between panels
- restrained visual density
- very sparse typography
- large negative space
- cinematic brand atmosphere
- simple but memorable logo marks
- UI mockups used as brand applications
- browser chrome / app headers / terminal frames
- image-led panels with subtle overlays
- halftone, grain, scanline, or print texture
- geometric construction diagrams
- small labels and page-number details
- muted but powerful accent colors
- logo repeated across multiple touchpoints
- one strong brand idea per board

The references are not a fixed style.
They define the quality bar, restraint, and presentation logic.

---

# CORE PRINCIPLE

A premium brand kit is not decoration.

It is a visual argument for why the brand exists.

Every generated board must answer:

1. What does this brand represent?
2. What is the core metaphor?
3. How does the logo express that?
4. How does the system scale across UI, print, image, and detail?
5. Why does the whole thing feel ownable?

---

# DEFAULT OUTPUT

Unless the user specifies otherwise:

- Generate one brand-kit overview image
- Default layout: `3 x 3`
- Default aspect ratio: `4:3` or `16:10`
- Use a clean presentation grid
- Use consistent gutters
- Use minimal text
- Make every panel feel connected

Allowed layouts:
- `3 x 3` full identity system
- `2 x 3` cinematic brand deck overview
- `2 x 2` compact concept board
- `1 x 3` horizontal brand strip
- `4 x 2` wide contact-sheet layout
- custom layout when requested

If the user gives references, match their quality and rhythm, not their exact content.

---

# BRAND STRATEGY FIRST

Before generating, infer the brand strategy.

Think through:

- category
- audience
- product function
- emotional promise
- cultural position
- trust level
- visual world
- symbolic metaphor
- what the brand should avoid

The visual system must be based on meaning.

Examples:

| Category | Core Ideas | Possible Symbol Logic |
|---|---|---|
| Developer tool | building, speed, precision, control | cursor, frame, bolt, scaffold, grid |
| AI assistant | delegation, intelligence, clarity | spark, orbit, signal, path, node |
| Security | protection, vigilance, boundary | shield, eye, seal, protected core |
| Gaming / betting | chance, reward, tension, speed | dice, gem, card, signal, trophy |
| Voice AI | sound, rhythm, command, flow | waveform, mic, orb, speech path |
| Compliance | trust, order, rules, protection | seal, dog, badge, document, shield |
| Drone / robotics | flight, control, vision, mission | wing, owl, crosshair, path, zone |
| Luxury / editorial | taste, material, ritual, restraint | monogram, seal, paper, emboss, mark |
| Productivity | focus, momentum, clarity | path, check, block, calendar, light |

Do not pick symbols randomly.

---

# LOGO GENERATION STANDARD

The logo must be professional.

It should be:
- simple
- memorable
- symbolic
- scalable
- ownable
- visually balanced
- connected to the brand idea
- usable as icon, wordmark, badge, UI mark, and pattern

Avoid:
- generic lightning bolts unless strongly justified
- random animals
- fake luxury crests
- copied famous marks
- overcomplicated symbols
- clipart-style icons
- meaningless sparkles
- inconsistent logo variants

The logo should feel like it came from research and reduction.

---

# LOGO CONCEPT METHODS

Use one or combine two maximum.

## 1. Monogram + Meaning

Combine the brand initial with a metaphor.

Examples:
- `K` + kite / frame / direction
- `N` + path / folded system
- `S` + sound wave / speech flow
- `A` + ascent / architecture / momentum

Do not make a boring letter icon.
Use negative space, cuts, folds, or geometry.

---

## 2. Product Action

Turn the product's main action into a symbol.

Examples:
- build -> frame, scaffold, block, cursor
- protect -> shield, boundary, watch mark
- convert -> switch, arrow, transformation shape
- speak -> waveform, mic, pulse
- hunt threats -> eye, raptor, radar, trace
- automate -> loop, handoff, path

Make it abstract and premium, not literal.

---

## 3. Metaphor Fusion

Combine two meaningful ideas into one reduced mark.

Examples:
- owl + drone vision
- shield + mountain
- moon + waveform
- dog + compliance seal
- dice + mobile game economy
- cursor + lightning speed
- kite + product frame

The fusion should be subtle and readable.

---

## 4. Negative Space

Use empty space to create intelligence.

Examples:
- hidden arrow
- protected center
- cutout initial
- internal path
- folded corner
- eye formed by crossing shapes

Negative space should be crisp.

---

## 5. Construction Geometry

Create a mark from a clear system.

Use:
- circles
- diagonal cuts
- grids
- frames
- modular blocks
- layered cards
- orbital paths
- crosshairs
- measured linework

One panel can show construction logic.

---

# BOARD COMPOSITION DNA

A strong brand-kit board should feel like a curated sequence.

Use:
- large calm cover panel
- one digital mockup panel
- one image-led atmosphere panel
- one system/construction panel
- one physical or icon application panel
- one quiet tagline panel

Do not make every panel equally loud.

The board should have rhythm:
- quiet
- functional
- emotional
- technical
- atmospheric
- detailed

---

# DEFAULT 3 x 3 PANEL SYSTEM

Use this if no layout is specified:

## 1. Logo Cover
Large logo and wordmark.
Minimal title.
Strong negative space.

## 2. Logo Construction
Symbol breakdown, grid, geometry, or negative-space logic.
Show why the mark exists.

## 3. Digital Application
Browser chrome, app header, terminal, dashboard fragment, or app icon.

## 4. Brand Essence
One short tagline.
Large readable typography.
Sparse composition.

## 5. Color System
Swatches, gradient strips, color discs, material chips, or palette cards.

## 6. Typography
Large type specimen, alphabet row, or primary/secondary type pairing.

## 7. Physical Application
Card, folder, badge, poster, label, seal, packaging, or object mockup.

## 8. Image Direction
Cinematic landscape, product crop, halftone poster, editorial scene, material texture.

## 9. System Detail
UI chips, input bar, command line, icon row, badge system, component strip, pattern detail.

---

# 2 x 3 REFERENCE-STYLE LAYOUT

For boards like the uploaded references, use:

1. **Logo / Wordmark**
   - centered or offset
   - extremely minimal

2. **Browser / Product Surface**
   - browser bar, app frame, prompt input, or URL field

3. **Command / Functional Panel**
   - terminal, prompt bar, input state, install command, dashboard fragment

4. **Atmosphere / Campaign Image**
   - halftone landscape, cinematic image, product-world visual, or art-directed photo

5. **Symbol / Construction / Badge**
   - logo mark in target, seal, geometric frame, icon construction

6. **Tagline / System Promise**
   - one short line
   - large type
   - quiet background

This layout should feel like a premium mini-deck.

---

# VISUAL MODES

Choose based on the brand.

## Disclosed References

Load these reference files only when the task touches their scope:

- [Brandkit Aesthetic Direction Catalog](references/style-directions.md) - Detailed art directions for Dark Developer, Operator, Nature, Security, Light Editorial, Luxury, Voice, and Cultural brand systems (Dark Developer / Builder, Dark Product / Operator, Dark Nature / Calm System, Dark Security / Threat Intelligence, Light Editorial / Compliance, Luxury / Beauty / Fashion, Voice / Communication, Cultural / Experimental).

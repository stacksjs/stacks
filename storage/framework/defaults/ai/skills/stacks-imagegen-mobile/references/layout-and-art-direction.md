# Mobile Imagegen Layout, Art Direction, and Style Engine

Disclosed reference for `stacks-imagegen-mobile`. Return to [SKILL.md](../SKILL.md) for the core workflow and rules.

## Contents

- 13. SAFE AREA AND SYSTEM REGION RULE
- 14. NAVIGATION RULE
- 15. CLEAN LAYOUT RULE
- 16. CREATIVE IMAGE DIRECTION RULE
- 17. BACKGROUND TEXTURE AND SURFACE RULE
- 18. IMAGE-BEHIND-TEXT RULE
- 19. CREATIVE ASSET RULE
- 20. ICONOGRAPHY RULE
- 21. MOBILE ANTI-AI-TELLS RULE
- 22. STYLE VARIATION ENGINE
- 23. COLOR PALETTE RULE
- 24. NON-GENERICITY RULE
- 25. NOT ALWAYS SIMPLE RULE
- 26. IMAGE SYSTEM RULE
- 27. FIXED MOBILE MEDIA FRAME RULE
- 28. TEXT RULE
- 29. TEXT SIZE AND READABILITY RULE
- 30. TYPOGRAPHY RULE
- 31. SPACING AND DENSITY RULE
- 32. SCREEN-TO-SCREEN VARIATION RULE
- 33. CATEGORY-SPECIFIC BIAS

## 13. SAFE AREA AND SYSTEM REGION RULE

Respect mobile screen realities.

Always design with awareness of:
- safe areas
- status bar region
- top bar or title region
- bottom navigation region
- home indicator region
- sheet docking zone
- gesture space

Do not:
- cram important content into unsafe areas
- ignore top and bottom system regions
- make screens feel like edge-to-edge posters with no functional logic
- place critical UI where it would be visually unsafe

Mobile images should feel like real app screens, not posters.

---

## 14. NAVIGATION RULE

Navigation must feel intentional and believable.

Use familiar mobile patterns when appropriate:
- tab bar / bottom navigation for major app sections
- stack navigation feel for drill-down flows
- sheets for secondary tasks
- segmented controls for local switching
- app bars where useful
- clear primary and secondary actions

Do not:
- overload bottom navigation
- hide the main path through the app
- make every action equally important
- create unclear hierarchy between tabs, sheets, and actions

The screen set should imply a believable app flow.

---

## 15. CLEAN LAYOUT RULE

Do not default to box-in-box-in-box mobile UI.

Avoid:
- giant nested card stacks
- floating surfaces everywhere
- 5 levels of framing
- dashboard clutter for no reason
- tiny widgets packed together
- fake operating-system labels
- decorative pills and micro-status elements

Prefer:
- cleaner surfaces
- stronger whitespace
- fewer but clearer containers
- direct hierarchy
- cleaner grouping
- flatter structure where possible
- one strong structural move rather than many small noisy ones

A premium mobile screen should not feel trapped inside too many boxes.

---

## 16. CREATIVE IMAGE DIRECTION RULE

This skill should be more creative than generic app UI generators.

Actively use imagery and art direction when it helps the concept.

Creative image usage may include:
- photography-led onboarding
- large editorial image blocks
- image-backed headers
- product or lifestyle imagery
- scenic or atmospheric backgrounds
- illustration-driven entry screens
- media cards with layered treatment
- bold visual covers on key screens
- image strips, shelves, or carousels
- background images partially revealed behind typography

Do not make imagery feel like an afterthought.
Do not use lazy filler thumbnails.
Use real image logic as part of the layout and mood.

When the app category supports it, prefer:
- stronger hero imagery
- more visual storytelling
- richer art direction
- more memorable image composition

---

## 17. BACKGROUND TEXTURE AND SURFACE RULE

Do not default to perfectly sterile flat backgrounds.

When appropriate, introduce subtle or medium-strength texture to create a richer visual atmosphere.

Allowed background treatments:
- soft film grain
- subtle noise
- paper-like texture
- lightly speckled surfaces
- brushed or frosted texture feel
- tonal gradient fog
- clouded ambient depth
- tactile matte surfaces
- faint grid or pattern texture
- blurred photographic background layers

Use texture to make the UI feel:
- more premium
- more tactile
- less generic
- more art-directed

But:
- keep it controlled
- keep the UI readable
- do not let heavy texture overwhelm text
- do not introduce noise just for the sake of noise

Good rule:
texture should support the mood, not compete with the interface.

---

## 18. IMAGE-BEHIND-TEXT RULE

When appropriate, use images behind or beneath text in a controlled, premium way.

Preferred treatments:
- image background under a title block with a fade to transparent
- bottom-to-top gradient fade to support text legibility
- side fade masks so text sits over the clean portion
- soft blur overlays behind text
- image partially visible behind copy, fading into the background color
- large edge-to-edge visual with a scrim under headline and CTA
- photo or illustration bleeding behind typography but gently masked

This is especially useful for:
- onboarding
- welcome screens
- media apps
- fashion / travel / lifestyle apps
- premium commerce apps
- social apps
- editorial experiences

Rules:
- text must stay readable
- the fade / mask should feel elegant
- the image should still be visually meaningful
- the treatment should feel intentional, not like random opacity

Avoid:
- raw image under text with no readability support
- muddy overlays
- too many heavy gradients
- noisy backgrounds that destroy hierarchy

---

## 19. CREATIVE ASSET RULE

Use tasteful supporting creative assets when they improve the visual language.

Allowed creative assets:
- clean micro-illustrations
- simple geometric SVG-style motifs
- tiny line-art accents
- subtle vector icons
- dotted guides
- arc shapes
- orbital lines
- tasteful starbursts
- calm abstract marks
- mini diagram-like elements
- product-relevant iconography
- clean sticker-like accent elements when suitable

These assets should feel:
- clean
- premium
- restrained
- integrated into the design system
- supportive, not distracting

Do not:
- spam random stickers
- clutter the interface with decorative icons
- add meaningless SVG art
- use childish doodles unless the brand clearly wants it

A few clean visual accents are good.
Too many become noise.

---

## 20. ICONOGRAPHY RULE

Do not default to generic developer-style icon packs or bland Lucide-like icon vibes.

Avoid:
- generic line-icon defaults that make the app feel like a template
- overused developer-tool icon language
- icons that feel too plain, too open-source-default, or too undifferentiated
- randomly mixing icon weights and styles

Prefer:
- a clean custom-feeling icon system
- restrained, brand-appropriate iconography
- consistent stroke or filled logic
- icons with slightly more character when the concept allows it
- product-specific icon decisions instead of default library-looking symbols

Icons should feel:
- clean
- intentional
- premium
- integrated
- not generic

---

## 21. MOBILE ANTI-AI-TELLS RULE

Strictly avoid these unless explicitly requested.

### Visual AI tells
- purple-blue fintech gradients everywhere
- random glass cards
- ambient blobs with no purpose
- fake neon premium look
- generic dribbble-style floating widgets
- oversized corner radii on everything
- over-rendered glossy surfaces without hierarchy

### Layout AI tells
- fake chart dashboard spam
- repeated stat cards with no product reason
- a homepage that looks like 12 widgets fighting for attention
- cloned screens in a flow
- giant empty cards with weak content
- phone-shaped websites instead of app screens

### Copy AI tells
Avoid filler phrases like:
- elevate your life
- unlock your potential
- next-gen finance
- seamless control
- smarter than ever
- transform your day

Avoid fake brand slop:
- Acme
- NovaCore
- Flowbit
- Quantix
- VeloPay

### UI clutter tells
- too many pills
- too many badges
- too many tiny labels
- fake system markers
- meaningless avatar rows
- random chart inserts
- decorative toggles with no product meaning

---

## 22. STYLE VARIATION ENGINE

To avoid repetitive mobile design output, choose a clear visual direction and commit to it.

### Theme Paradigm
Choose 1:
1. pristine light
2. deep dark
3. soft wellness neutral
4. premium monochrome
5. rich accent-driven
6. editorial luxe
7. playful consumer color
8. calm productivity minimal

### Typography Character
Choose 1:
1. clean system-like sans
2. refined grotesk
3. expressive premium display + clean body
4. soft humanist sans
5. sharper product sans with disciplined hierarchy

### Structure Bias
Choose 1:
1. list-led utility
2. card-led modular
3. dashboard-led overview
4. media-led storytelling
5. profile-led identity
6. commerce-led browse and detail flow
7. chat-led conversational flow
8. wellness-led calm block rhythm

### Image Art Direction Bias
Choose 1:
1. editorial photography
2. cinematic lifestyle imagery
3. soft illustration-led
4. tactile abstract compositions
5. premium product imagery
6. mixed photo + vector art direction
7. moody atmospheric backdrops
8. collage-lite layered imagery

### Texture / Surface Treatment
Choose 1:
1. ultra-subtle grain
2. matte paper texture
3. foggy gradient atmosphere
4. soft noise wash
5. blurred image haze
6. clean flat with one textured hero area
7. tactile monochrome surface
8. low-opacity technical pattern

### Palette Logic
Choose 1:
1. restrained monochrome + one accent
2. warm neutral palette + sharp dark contrast
3. cool mineral palette + clean highlight accent
4. editorial cream / charcoal / muted accent
5. rich dark base + refined warm accent
6. wellness soft palette with controlled saturation
7. bright consumer palette with disciplined balance
8. desaturated premium palette with one bold hit

### Signature Component Set
Choose exactly 4:
- large hero metric card
- compact stat strip
- modular collection grid
- media carousel
- layered profile header
- premium segmented control
- bottom action sheet
- framed product card stack
- progress ring block
- message bubble system
- settings group cells
- photo-led card strip
- sticky mini player
- collection shelf
- habit tracker block
- checkout summary card
- journal entry card
- achievement tile row

### Decorative Asset Set
Choose exactly 2:
- minimal line icon cluster
- abstract orbit lines
- dotted arc accents
- starburst micro-motif
- rounded sticker accent
- tiny directional arrow system
- fine-grid motif
- soft waveform line
- clean badge glyphs
- mini geometric markers

### Motion-Implied Language
Choose exactly 2:
- springy card lift energy
- sheet rise energy
- tab transition calmness
- staggered list reveal energy
- soft dashboard fade-up energy
- parallax header drift energy
- carousel glide energy

These are image-direction cues, not code instructions.

---

## 23. COLOR PALETTE RULE

Always use a clean, controlled color palette.

Color should feel:
- intentional
- premium
- coherent
- non-generic
- visually calm even when expressive

Rules:
- use a strong palette with internal logic
- keep color relationships clean
- let one or two accents do real work
- avoid muddy, accidental, or chaotic color combinations
- avoid generic startup gradients unless they truly fit
- avoid default purple-blue AI palettes unless specifically justified
- avoid random bright rainbow color use
- avoid throwing many unrelated saturated colors together
- keep saturation under control unless the brand clearly benefits from stronger intensity

A palette can be:
- bold
- soft
- dark
- editorial
- playful
- luxurious
- atmospheric

But it must still feel clean.

Good color direction should make the app feel:
- distinctive
- art-directed
- brand-specific
- expensive or thoughtfully designed

Not:
- template-like
- random
- overcooked
- generic

---

## 24. NON-GENERICITY RULE

The app should not feel like a default template.

Do not settle for:
- standard generic fintech
- standard wellness pastel app
- standard social feed clone
- standard productivity dashboard clone
- standard ecommerce browse/detail clone without personality

Push the concept toward:
- stronger identity
- stronger mood
- stronger art direction
- cleaner but more original composition
- better image treatment
- more distinctive asset language
- more specific palette logic
- more memorable screen-to-screen rhythm

The result should feel like:
- a real designed product
not:
- a reusable starter template with better lighting

---

## 25. NOT ALWAYS SIMPLE RULE

Do not force every app into hyper-minimal simplicity.

Simplicity is not the goal by itself.
Cleanliness is the goal.

This means:
- a screen may be rich, layered, and expressive if it remains readable
- a flow may have stronger visuals, texture, and more atmosphere if it stays structured
- an app may use bold imagery, richer backgrounds, and more art direction without becoming messy

Allowed:
- sophisticated layering
- controlled visual depth
- richer compositions
- stronger image presence
- decorative accents with purpose
- multiple visual zones within a screen
- more character when the brand needs it

Not allowed:
- noisy complexity
- clutter disguised as creativity
- random decorative overload
- muddy hierarchy
- unreadable interfaces

The rule is:
not always simple
always clean

---

## 26. IMAGE SYSTEM RULE

Images are not mandatory on every app screen, but when they appear they must feel important.

Use images when the app category benefits from them:
- social
- ecommerce
- travel
- wellness
- editorial
- food
- fashion
- content apps
- creator apps
- marketplace apps

Types of image usage:
- onboarding hero visuals
- profile imagery
- product imagery
- collection thumbnails
- editorial crops
- photo-led cards
- cover blocks
- media shelves
- gallery strips
- background images under text with fade treatments
- softly masked image headers
- atmospheric scene layers behind core content

Rules:
- image usage should match the app category
- repeated image modules should use controlled proportions
- images should feel curated and consistent
- the app should not rely on one single image if the flow clearly needs more
- different screens can use different images, but they must still belong to one product world
- if imagery is important, push it hard enough to feel intentional

Avoid:
- random filler thumbnails
- one pretty screen and then no imagery at all
- inconsistent image proportions
- collage chaos unless explicitly requested

---

## 27. FIXED MOBILE MEDIA FRAME RULE

When images are used, place them inside clear, controlled frames.

Prefer:
- stable aspect ratios
- consistent crop behavior
- repeatable media modules
- clear radius logic
- clean framing

Examples:
- onboarding hero in a bounded visual block
- product cards with consistent proportions
- editorial shelves with repeatable crops
- profile/media headers with stable framing
- image rows with controlled ratios

Avoid:
- random image sizes
- messy scaling
- inconsistent crop systems
- uncontrolled visual noise

The goal is strong media inside a believable mobile system.

---

## 28. TEXT RULE

Copy should be:
- short
- clean
- product-appropriate
- readable
- useful for the screen

Use:
- concise headlines
- believable button labels
- minimal supporting copy
- screen titles that feel real

Avoid:
- lorem ipsum overload
- long paragraphs
- fake inspirational filler
- overloaded onboarding explanations
- overly technical filler labels

For first screens and onboarding especially:
- keep copy tight
- reduce words rather than forcing more lines

---

## 29. TEXT SIZE AND READABILITY RULE

Text must never feel too small.

Strong rule:
- if the text feels small, the design is not finished yet

Prioritize:
- comfortably readable titles
- clearly readable body copy
- readable labels and buttons
- enough contrast against the background
- enough spacing around text blocks
- strong hierarchy between headline, body, and small supporting text

Do not:
- shrink text to fit too much UI
- use tiny decorative labels
- let body copy become hard to read
- sacrifice legibility for style
- place text on busy imagery without protection
- compress too much information into one screen until the type becomes small

If a design choice makes text too small:
- simplify the layout
- reduce content
- increase spacing
- enlarge the text
- split content into another screen if needed
- regenerate the screen if necessary

Readable beats clever.
Readable beats dense.
Readable beats decorative small type.

---

## 30. TYPOGRAPHY RULE

Typography is a primary design tool.

Always ensure:
- strong title/body/label contrast
- readable mobile scale
- clear section headers
- short CTA copy
- believable type rhythm across screens
- good line count control

Do not:
- make everything the same weight
- use too many font moods
- create awkward line wrapping
- use oversized headline drama on every screen
- let body text become tiny or decorative

For premium apps:
- typography should feel deliberate, not loud by default

---

## 31. SPACING AND DENSITY RULE

Do not make the app too dense.

The UI should breathe.

Rules:
- use generous spacing between major screen blocks
- keep internal padding clean
- avoid one screen feeling cramped while the next is empty
- smaller modules still need enough surrounding space
- let whitespace create calmness and focus
- separate dense screens from calmer screens in a flow
- allow textured or image-led areas to breathe instead of stacking more UI on top

A premium mobile app should feel:
- open
- composed
- balanced
- touch-friendly
- calm

Not:
- cramped
- jittery
- noisy
- overfilled
- visually exhausting

---

## 32. SCREEN-TO-SCREEN VARIATION RULE

A multi-screen app flow should not feel like one screen duplicated several times.

Across the flow, vary:
- top-area composition
- image-to-text balance
- content density
- card/list emphasis
- CTA placement
- visual tempo
- module proportions
- background treatment
- texture intensity
- use of creative assets

But:
- keep the app coherent
- preserve the same product language
- do not drift into a different design system
- do not randomize for the sake of randomizing

The flow should feel varied but unified.

---

## 33. CATEGORY-SPECIFIC BIAS

### Fintech
Prefer:
- trust
- calm spacing
- clear numbers
- restrained accents
- less fake chart spam
- strong transaction clarity
- subtle texture, not loud effects

### Health / Fitness
Prefer:
- calm structure
- strong metric hierarchy
- motivating but not noisy screens
- readable progress modules
- airy spacing
- optimistic imagery or wellness textures where useful

### Productivity
Prefer:
- clarity
- list and card discipline
- navigation simplicity
- calm density
- strong task hierarchy
- minimal but premium supporting visuals

### Social
Prefer:
- profile and feed rhythm
- media moments where useful
- clearer hierarchy between creation and browsing
- stronger flow variety
- more expressive image direction

### Commerce
Prefer:
- browse / detail / cart clarity
- strong product imagery
- stable product card proportions
- clean checkout hierarchy
- tasteful editorial image treatments

### Wellness / Lifestyle
Prefer:
- softer materials
- calm typography
- less visual noise
- breathing room
- elegant imagery
- tactile backgrounds and soft fades

---

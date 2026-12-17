---
title: Visual Page Builder
description: Compose responsive STX pages visually in the Stacks Admin Panel, generate layouts with AI, embed ./resources/components, and sync directly with ./resources/views.
---
# Visual Page Builder

The Stacks Admin Panel ships a built-in Visual Page Builder at `/library/page-builder` (also accessible via **Library > Page Builder**, **Content > Pages > Visual Builder**, and Spotlight `Cmd+K`).

Unlike hosted website builders that lock your markup behind a proprietary cloud database, every page built visually in Stacks compiles to clean, Git-owned `.stx` templates using semantic HTML and `ts-css` utility classes inside your project's `./resources/views/` directory.

## Visual Studio Capabilities

- **12 Responsive Section Blocks**: `Navigation Bar`, `Hero Banner`, `Logo Cloud`, `Features Grid`, `Content Split`, `Metrics Strip`, `Pricing Tiers`, `Testimonials`, `FAQ Accordion`, `Call to Action`, `Footer`, and `./resources Component` blocks.
- **MediaHQ Asset Integration**: Click **Browse MediaHQ** inside `Hero Banner` or `Content Split` blocks to search, filter by tags or favorites, upload new images, and insert assets from [MediaHQ](/dashboard/mediahq) with live canvas previews and generated `<img>` markup.
- **Themes & Typography**: Switch live between 5 palettes (`Midnight`, `Editorial`, `Ocean`, `Forest`, `Sunset`) and 3 typography pairings (`Modern Sans`, `Editorial Serif`, `Developer Mono`), or start from 4 one-click full-page starter templates.
- **Undo / Redo History & Keyboard Shortcuts**: Undo (`Cmd/Ctrl+Z`) and redo (`Cmd/Ctrl+Shift+Z` or `Ctrl+Y`) across block edits, reordering, starter template switches, and AI generations (with coalesced typing snapshots and native text-input undo preserved while typing). Save directly with `Cmd/Ctrl+S`, reorder the selected section with `Alt+Up`/`Alt+Down`, and stay protected against accidental tab closure when you have unsaved edits.
- **Drag-and-Drop Outline & On-Canvas Controls**: Drag sections in the **Outline** rail to reorder them, or use the interactive floating toolbar on the selected canvas section to move, duplicate, delete, or insert a new section directly below it.
- **Live Preview & `.stx` Source Modes**: Toggle between **Visual Canvas**, **Split View**, and **`.stx Source`** with **Desktop**, **Tablet**, and **Mobile** preview frames, one-click **Live** route preview for saved pages, copy, and `.stx` file download.

## AI Page Generation

Click **Generate with AI** in the studio header to synthesize a complete multi-section page from a natural-language brief:

1. When an AI provider is configured in `config/ai.ts` (such as OpenAI or Anthropic), `POST /api/dashboard/page-builder/generate` uses `@stacksjs/ai` to generate tailored page structure and copy.
2. When no cloud API key is configured locally, Stacks falls back automatically to **Stacks Smart Blueprint AI**, generating a structured multi-section visual document immediately without external network calls.
3. Every generated page lands on the live visual canvas where you can refine any block, switch themes, or edit `.stx` metadata before saving to `./resources/views/`.

## Direct `./resources/` Synchronization

Open the **Files** tab in the left rail to inspect your project's live `./resources/` tree:

- **`./resources/views/`**: Opens existing pages. Pages saved by Page Builder begin with a leading `{{-- @stacks-page-builder {...} --}}` metadata comment so reopening them restores every visual block and property losslessly.
- **`./resources/components/`**: Click **+ Insert** on any project component to embed `<ComponentName />` (with optional JSON props) directly onto your visual page.
- **`./resources/layouts/` & `./resources/partials/`**: Listed for reference alongside your views and components.

## Hand-Authored Template Protection & Guards

- **Read-only inspection for hand-authored `.stx` files**: Views in `./resources/views/` without a `@stacks-page-builder` marker (such as `index.stx` or `coming-soon.stx`) open in read-only `.stx Source` mode so custom code is never clobbered silently.
- **Overwrite confirmation & deletion guard**: Saving over a hand-authored view requires explicit confirmation (`409` conflict guard), and `DELETE /api/dashboard/page-builder` refuses (`403`) to delete hand-authored templates.
- **Local-only writes & admin-only routes**: Writing and deleting `.stx` source files on disk is restricted to local deployments (`isLocalDeployment()`), and all `/api/dashboard/page-builder*` endpoints remain strictly admin-only.

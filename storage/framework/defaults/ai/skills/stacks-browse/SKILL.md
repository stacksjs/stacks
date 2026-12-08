---
name: stacks-browse
description: Use for headless browser QA over Chrome DevTools Protocol with Bun (no Playwright/Puppeteer) - crawling, screenshots, responsive, console/network, a11y.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript, a Chromium-family browser on the machine
allowed-tools: Read Edit Write Bash Grep Glob
argument-hint: "[URL or QA scenario]"
---

# /stacks-browse - Headless Browser QA (zero dependencies)

You are a QA engineer testing Stacks applications with a **dependency-free** headless
browser driver. It uses **no Playwright, no Puppeteer, no npm packages** - it launches a
Chromium-family browser already on the machine and drives it over the Chrome DevTools
Protocol (CDP) using only Bun's native `Bun.spawn`, `fetch`, and `WebSocket`.

The driver lives at `storage/framework/defaults/ai/skills/stacks-browse/scripts/browse.ts`. Run it with `bun`:

Keep `chrome.ts` beside the driver when copying the standalone skill. It is the
Chrome executable preparation shared with `@stacksjs/testing/browser` and uses
only Bun and Node APIs.

```bash
bun storage/framework/defaults/ai/skills/stacks-browse/scripts/browse.ts <command> <url> [flags]
```

Every command prints a JSON result. Screenshots are written under `storage/framework/runtime/shots/` by
default; **Read the PNG** to view it.

Every command accepts `--scale N` for the native device-pixel ratio, defaulting
to `1`. It must be one positive finite number. The driver applies it before
navigation, including scenario runs and every responsive or crawl page. To
qualify Retina behavior, inspect the page's actual `devicePixelRatio`, canvas
backing dimensions or resolution media query; a requested value alone is not
evidence. Scenario reports include the requested `scale`.

## Browser discovery (no install step)

The driver finds a browser at runtime in this order, and falls through to the next if one
won't launch:

1. `$BROWSE_BROWSER` (explicit override - set to an absolute browser path)
2. PATH: `google-chrome-stable`, `google-chrome`, `chromium`, `chromium-browser`, `brave-browser`, `microsoft-edge`, …
3. macOS app bundles (Google Chrome, Chromium, Brave, Edge)
4. A Chromium binary already cached on disk (e.g. under `~/Library/Caches/ms-playwright`) -
   the **binary only** is borrowed; Playwright is never imported.

A candidate is validated with `--version` before use, so a dead wrapper (e.g. a Homebrew
shim pointing at an uninstalled `.app`) is skipped automatically. If none launch, it tells
you to `brew install --cask chromium` or set `BROWSE_BROWSER`.

Startup waits up to 15 seconds for the running browser's valid DevTools port. An exited process or expired deadline fails launch; page readiness and scenario assertions have separate budgets.

## Default Stacks dev URLs

- Frontend: `http://localhost:3000`
- Backend API: `http://localhost:3001`
- Admin dashboard: `http://localhost:3002`
- Docs: `http://localhost:3005`
- API: `http://localhost:3008`

For headless dashboard QA, start the server with
`./buddy dev:dashboard --no-native`. Never point `CRAFT_BIN` at a
missing file to suppress the native window because invalid binary overrides are
configuration errors.

> Pages with an open HMR/SSE connection never reach "network idle"; the driver waits for
> the load event (with a timeout) plus a short settle, so it won't hang on the dev server.

## Commands

### Navigate
```bash
bun storage/framework/defaults/ai/skills/stacks-browse/scripts/browse.ts navigate <url>
```
Reports: `title`, HTTP `status` of the main document, `loadMs`, `consoleErrors`, request count, and which browser was used.

### Screenshot
```bash
bun storage/framework/defaults/ai/skills/stacks-browse/scripts/browse.ts screenshot <url> [--viewport 1280x900] [--full] [--element "SELECTOR"] [--scale 2] [--out path.png] [--cookie "name=value"] [--settle 1500]
```
- `--full` captures the entire scroll height (via `Page.getLayoutMetrics` + `captureBeyondViewport`).
- `--element` clips to a CSS selector's bounding box.
- `--scale 2` renders at 2× (retina).
- `--cookie` pre-seeds cookies before navigation (repeatable). Use it for gated pages, e.g. the coming-soon bypass: `--cookie "stacks_coming_soon_bypass=<secret>" --cookie "stacks_coming_soon_preview=<secret>"`.
- `--settle` waits N ms after the load event before capturing (default 700). Stretch it when the page has load-triggered entrance animations, or the shot can catch elements mid-fade.
- `--scheme light|dark` emulates `prefers-color-scheme`, so theme-aware pages (auto dark mode) can be captured in both schemes without changing the host OS setting.
- Default output: `storage/framework/runtime/shots/<path>.png`.

### Responsive
```bash
bun storage/framework/defaults/ai/skills/stacks-browse/scripts/browse.ts responsive <url> [--out-dir DIR]
```
Full-page screenshot at each breakpoint and a horizontal-overflow check:

| Device | Width | Height |
|--------|-------|--------|
| Mobile S | 320 | 568 |
| Mobile L | 428 | 926 |
| Tablet | 768 | 1024 |
| Desktop | 1280 | 720 |
| Wide | 1920 | 1080 |

Reports `horizontalOverflowPx` per breakpoint (0 = no overflow). Shots in `storage/framework/runtime/shots/responsive/`.
Overflow is measured against the requested device width, so mobile Chrome's
automatic viewport expansion cannot hide a page wider than the device.

### Monitor (console + network)
```bash
bun storage/framework/defaults/ai/skills/stacks-browse/scripts/browse.ts monitor <url> [--ms 5000]
```
Watches for `--ms` after load. Reports console errors/messages, failed requests (≥400), slow requests (>3s), and total requests.

### Snapshot (accessibility / structure)
```bash
bun storage/framework/defaults/ai/skills/stacks-browse/scripts/browse.ts snapshot <url>
```
Extracts headings, links (`text -> href`), buttons, forms (action + field count), and ARIA landmarks - useful for auditing structure and catching broken links.

### Scenario (stateful SPA interactions)
```bash
bun storage/framework/defaults/ai/skills/stacks-browse/scripts/browse.ts scenario <url> \
  --scale 2 \
  --step '{"action":"click","selector":"button[data-open]"}' \
  --step '{"action":"focus","selector":"input[name=name]"}' \
  --step '{"action":"evaluate","expression":"window.__stxDevtools?.stats()"}' \
  --step '{"action":"fill","selector":"input[name=name]","value":"Example"}' \
  --step '{"action":"click","selector":"button[type=submit]"}' \
  --step '{"action":"assert","selector":"main","text":"Saved"}' \
  --step '{"action":"assert","selector":"[role=dialog]","absent":true}' \
  --out storage/framework/runtime/shots/scenario.png
```

Steps run in order within one isolated browser page, preserving reactive STX state and SPA navigation. Supported actions are `click`, `fill`, `focus`, `press`, `wait`, `evaluate`, and `assert`. Each step is a JSON object passed through a repeatable `--step` flag. Click and focus steps may include `text` to select the matching control from their CSS selector. They scroll matched controls into view before interacting, including controls inside horizontal overflow regions. Evaluate steps run a JavaScript expression in the isolated page and return its serialized value, which is useful for inspecting STX signals and DevTools state between interactions. The command reports every completed step, the final URL and page text, console messages, console exceptions, failed requests, and an optional screenshot. It exits nonzero when the scenario assertion, evaluation, browser console, or network fails.
On a failed step, execution stops and the report retains its number and error,
the completed steps, final page state and requested screenshot.
If final page or screenshot collection fails, the report keeps the completed
steps and available console/network observations, sets the missing result to
`null`, and records its phase and error in `collectionErrors`. The command still
exits nonzero. A missing capture does not qualify an older raster as evidence.
Use `{"action":"assert","selector":"...","absent":true}` to verify that an element is missing or hidden after an interaction.
An `evaluate` step awaits a promise, so judge an open or close animation by sampling it: return a promise that reads `getComputedStyle(el)` on every `requestAnimationFrame` for the length of the transition, and read `transitionProperty` too. A browser window that is hidden or in the background draws no frames, so the same transition there jumps to its end value and reads as no animation.
Use `{"action":"assert","selector":"button","text":"Save","focused":true}` to verify keyboard focus and focus restoration.
`press` sends native virtual key codes for Enter, Escape, Tab, the arrow keys,
Home, End, PageUp, PageDown, Backspace, Delete and Insert. Focus a scrollable
region before pressing its navigation keys to exercise browser scrolling;
an evaluated assignment to `scrollTop` does not verify keyboard input.
Unsupported named keys fail the scenario instead of reporting a successful press.
For asynchronous results, use `{"action":"assert","selector":"button","text":"Sound on","timeoutMs":2000}`. This observes the actual visible result until it matches or the bounded budget expires. Ordinary assertions remain immediate. Only assertions accept `timeoutMs`, an integer from 0 to 30000; protocol and evaluation failures are not retried.

### Crawl (whole-site browser audit)
```bash
bun storage/framework/defaults/ai/skills/stacks-browse/scripts/browse.ts crawl <url> [--viewport 1280x900] [--max 500] [--path /extra-route] [--settle 350] [--progress] [--summary]
```
Uses a fresh isolated page target per route, waits for each target to fully close,
and relaunches Chromium if its DevTools session or target lifecycle fails during a long audit, while
following every same-origin link it discovers.
The viewport is deterministic and defaults to `1280x900`; pass `--viewport 768x1024`
to repeat the same route audit at a tablet breakpoint.
Each page is checked for a non-200 document, console exceptions, failed
requests, and horizontal overflow. Repeat `--path` to seed routes that are not
linked from the starting page. The command prints every crawled path and exits
nonzero when any page fails. Add `--progress` to stream each completed page
during a long audit. Add `--summary` to report totals and compact failure
diagnostics without printing every visited path or overflowing element.

## Stacks-Specific QA

When testing a Stacks app, check:
- **Dashboard routes** - admin pages rendering? (`localhost:3002`)
- **API health** - `GET localhost:3008/api/health` returns ok? (`/api/health`, not
  `/health`: the probe is mounted under `/api` so it cannot collide with a page of
  the same name, and the API port answers `/api` only - every other path is a 404
  there by design, so point page checks at the frontend instead.)
- **Auth flow** - `/login`, `/register`
- **CMS/blog** - `/blog`, post detail pages, `/blog/feed.xml`, `/blog/sitemap.xml`
- **STX components** - do custom components render server-side?
- **ts-css CSS** - utility classes generating styles?
- **Links** - run `snapshot` and verify hrefs resolve (no `/blog/index`, no `/api/blog/*` 404s).
- **Both ways in** - a dashboard page loaded directly and the same page reached by a sidebar click receive the utility stylesheet and the layout's `<style>` in a different order, so two rules of equal weight on one element resolve differently. Check a layout or overlay fix by both routes.

## Rules

- **No npm install.** Never add Playwright/Puppeteer. The driver is self-contained.
- **The browser is always killed** in a `finally` block; a fresh temp profile per run (no shared cookies/sessions).
- **Never submit forms with real data** unless explicitly asked.
- **Local URLs are fine** (`localhost`, `127.0.0.1`).
- **Report what you see, not what you expect.** Read the PNGs.

## Extending

The CDP client (`Cdp` class in `browse.ts`) exposes `send(method, params)` and
`waitFor(event, predicate)`. New QA commands (click, fill, hover, PDF export, coverage)
are a few lines each on top of `Page.*`, `Input.*`, `Runtime.evaluate`, and `DOM.*` - no
new dependencies required.

## Downstream

> **QA complete.** Run `/stacks-retro` to review this development session.

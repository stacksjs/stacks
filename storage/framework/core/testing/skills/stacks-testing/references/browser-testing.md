# Headless Browser Testing (`@stacksjs/testing/browser`) and Page Audits

Deep reference for `stacks-testing`. Load when writing CDP browser tests, intercepting requests next to live reload, running `buddy test:page-audit` / Lighthouse budgets, or debugging macOS Chrome behavior.

## Table of Contents

- [Quick start](#quick-start)
- [CDP session API and shared Chrome lifecycle](#cdp-session-api-and-shared-chrome-lifecycle)
- [Request interception next to live reload](#request-interception-next-to-live-reload)
- [Page audit and duplicate detection](#page-audit-and-duplicate-detection)
- [macOS Chrome clone and updater behavior](#macos-chrome-clone-and-updater-behavior)
- [CLI page audit and Lighthouse budgets](#cli-page-audit-and-lighthouse-budgets)

## Quick start

`@stacksjs/testing/browser` drives an installed Chrome over CDP using Bun's native WebSocket (no Playwright/Puppeteer). Imported as a subpath so non-browser tests never load it.

```ts
import { auditPage, launch, navigate, pageAuditClean, settle } from '@stacksjs/testing/browser'

const { cdp, close } = await launch({ viewport: { width: 390, height: 844, mobile: true } })
try {
  const off = cdp.on('Network.requestWillBeSent', params => requests.push(params.request.url))
  await navigate(cdp, 'http://localhost:3000/dashboard')   // settles: loaded + network quiet 1s
  expect(await cdp.evaluate('document.title')).toBe('Dashboard')
  expect(cdp.errors).toEqual([])                          // exceptions, console.error, failed requests, dialogs
  off()
}
finally { await close() }

const report = await auditPage('http://localhost:3000/pricing') // launches its own Chrome, or pass { cdp }
expect(pageAuditClean(report)).toBe(true) // no duplicate /api/ requests, failed same-origin requests, or errors
```

## CDP session API and shared Chrome lifecycle

- **`Cdp` methods:** `send`, `evaluate`, `on(method, fn)` (returns unsubscribe), `off`, `once(method, match?, timeoutMs?)`, `intercept(patterns, handler)`, `errors`, `inFlight: Map<requestId, 'METHOD url'>` (SSE/event streams leave `inFlight` once response starts so live pages still settle), `closed` (fails pending commands immediately if Chrome exits).
- **`launch(options)`:** enables Page/Runtime/Network/Log, sets 1440x1000 viewport, quiets stx HMR (`*/_stx/hmr*`) with a long retry, auto-accepts JS dialogs into `errors`, strips `HeadlessChrome` from UA, and passes `--use-mock-keychain`. `profile` persists one profile across relaunches.
- **Shared Chrome per process, isolated context per `launch()`:** matching executable/headless/args reuse one Chrome process while giving each `launch()` its own cookies, storage, cache, and service workers. `close()` disposes the context and lingers 1.5s; call `closeSharedBrowsers()` to stop immediately. Pass `profile`, `shared: false`, or `STACKS_BROWSER_SHARED=0` for a dedicated Chrome.
- **`findChrome()`** returns the Chrome path or `null`: `test.skipIf(!findChrome())(...)` keeps a suite green on a machine without one. **`waitFor(read, timeoutMs?, { label })`** polls until `read()` is truthy and names what never happened; use it instead of a fixed sleep.
- **`settle(cdp, { quietMs, timeoutMs, includeSpeculative? })`:** resolves `false` (does not throw) if network never quiets. `includeSpeculative: false` excludes Chrome `Prefetch` / `Sec-Purpose: prefetch` via `cdp.foregroundInFlight`. `navigate` and `auditPage` accept the same option.
- **`click(cdp, selector | { selector, text }, { timeoutMs? })`:** scrolls unique target into view, waits for stable geometry across two animation frames, verifies enabled + unobscured hit test, and dispatches real Chrome mouse input. Prefer it over synthetic DOM clicks.

## Request interception next to live reload

Chrome keeps one `Fetch.enable` pattern set per session, so `Cdp` layers handlers:

- `const remove = await cdp.intercept([{ urlPattern: '*/api/slow*' }], (paused, cdp) => ...)` delivers only requests matching its patterns.
- `quietLiveReload(cdp, patterns?)` is one layer (`launch()` installs it automatically), so your own `cdp.send('Fetch.enable')` merges into the union without needing `quietLiveReload: false`.
- First answer (`continueRequest` / `fulfillRequest` / `failRequest`) wins; unhandled pauses continue automatically unless held by your own pattern with no listener.
- `matchesUrlPattern(pattern, url)` and `pausedRequestMatches(pattern, paused)` expose Chrome's matching rules.

## Page audit and duplicate detection

- `auditPage(url, { cdp?, launch?, viewport?, isApiRequest?, beforeNavigate?, pageLoads?, quietMs, timeoutMs })` returns `{ url, finalUrl, apiRequests, duplicates, loads, failed, errors, settled, durationMs }` without throwing on page errors. Use `beforeNavigate` to seed auth tokens via `Page.addScriptToEvaluateOnNewDocument`. `formatPageAudit(report)` prints a single-line summary.
- Duplicates are counted **per page load** (a redirect `/today -> /home` or history push to a new path starts a new load; query/hash changes stay in the same load). Pass `pageLoads: 'visit'` to count across the whole visit. Pure helpers: `splitPageLoads`, `loadDuplicates`.

## macOS Chrome clone and updater behavior

- On macOS, GoogleUpdater can SIGTERM processes using Chrome's bundle ID after ~30s while an update is pending. When `CHROME_PATH` is unset, `launch()` runs `prepareMacChrome()`: a `cp -cR` clone in temp with `KS*` updater keys stripped, its own `CFBundleIdentifier`, and an ad-hoc signature, verified once via a digest (`Chrome.app.verified`) and reused in ~100ms.
- `--use-mock-keychain` prevents an invisible "Chrome Safe Storage" Keychain prompt from hanging the first HTTP navigation.
- The first browser test after a Chrome update pays ~15-30s once for the clone.
- Real-Chrome framework tests (`core/testing/tests/browser.test.ts`) run locally when Chrome exists; in CI set `STACKS_BROWSER_TESTS=1` (or `STACKS_BROWSER_TESTS=0` to skip locally).
- Note on in-app browser panes: hidden tabs suspend `requestAnimationFrame` and `IntersectionObserver` (`document.hidden === true`), so verify timing and animations via real CDP or DOM state rather than hidden tabs.

## CLI page audit and Lighthouse budgets

```bash
buddy test:page-audit --url /,/dashboard --base http://localhost:3000
buddy test:page-audit --url http://localhost:3000/pricing --mobile --json
buddy test:page-audit --lighthouse --sitemap public/sitemap.xml --base http://localhost:3000 --min-score 100
```

- Exits 1 on duplicate API requests, failed same-origin requests, console/page errors, or non-settling pages.
- `--lighthouse` runs mobile and desktop profiles (`--device mobile|desktop|both`, `--output DIR`) requiring every category >= `--min-score` (default 100) and reports top TBT/metric culprits on failure. Sitemap canonical hosts map onto `--base`.
- For Basic-auth previews, pass `--basic-auth` with `STACKS_AUDIT_USERNAME` and `STACKS_AUDIT_PASSWORD` in env.

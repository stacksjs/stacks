/**
 * The bar's stylesheet. It lives inside a closed shadow root, so nothing
 * here can reach the page and nothing on the page can reach it.
 *
 * One accent colour. Green, amber and red appear only where they carry a
 * meaning (a status, a slow statement, a failure).
 */
export const styles: string = /* css */ `
:host {
  all: initial;
  --bg: #ffffff;
  --bg-2: #f5f6f7;
  --bg-3: #ebedf0;
  --fg: #15171a;
  --fg-2: #4a5058;
  --fg-3: #7a818b;
  --line: #dfe2e6;
  --accent: #2f5bea;
  --accent-bg: #e8eeff;
  --ok: #17803d;
  --warn: #a35a00;
  --warn-bg: #fff4de;
  --bad: #c5221f;
  --bad-bg: #fde9e8;
  --shadow: 0 -1px 0 var(--line), 0 -8px 24px rgba(15, 20, 30, 0.08);
  --sans: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  --bar: 34px;
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 2147483000;
  display: block;
  font: 12px/1.45 var(--sans);
  color: var(--fg);
  color-scheme: light dark;
  -webkit-text-size-adjust: 100%;
  pointer-events: none;
}
@media (prefers-color-scheme: dark) {
  :host {
    --bg: #16181c;
    --bg-2: #1d2025;
    --bg-3: #272b31;
    --fg: #e8eaed;
    --fg-2: #b3b9c2;
    --fg-3: #858c96;
    --line: #2e3238;
    --accent: #8eaaff;
    --accent-bg: #222b45;
    --ok: #5fce85;
    --warn: #e8a84a;
    --warn-bg: #3a2c12;
    --bad: #ff8078;
    --bad-bg: #401d1b;
    --shadow: 0 -1px 0 var(--line), 0 -8px 24px rgba(0, 0, 0, 0.4);
  }
}
:host([data-theme="dark"]) {
  --bg: #16181c;
  --bg-2: #1d2025;
  --bg-3: #272b31;
  --fg: #e8eaed;
  --fg-2: #b3b9c2;
  --fg-3: #858c96;
  --line: #2e3238;
  --accent: #8eaaff;
  --accent-bg: #222b45;
  --ok: #5fce85;
  --warn: #e8a84a;
  --warn-bg: #3a2c12;
  --bad: #ff8078;
  --bad-bg: #401d1b;
  --shadow: 0 -1px 0 var(--line), 0 -8px 24px rgba(0, 0, 0, 0.4);
  color-scheme: dark;
}
:host([data-theme="light"]) {
  --bg: #ffffff;
  --bg-2: #f5f6f7;
  --bg-3: #ebedf0;
  --fg: #15171a;
  --fg-2: #4a5058;
  --fg-3: #7a818b;
  --line: #dfe2e6;
  --accent: #2f5bea;
  --accent-bg: #e8eeff;
  --ok: #17803d;
  --warn: #a35a00;
  --warn-bg: #fff4de;
  --bad: #c5221f;
  --bad-bg: #fde9e8;
  --shadow: 0 -1px 0 var(--line), 0 -8px 24px rgba(15, 20, 30, 0.08);
  color-scheme: light;
}
*, *::before, *::after { box-sizing: border-box; }
.root { pointer-events: auto; background: var(--bg); box-shadow: var(--shadow); display: flex; flex-direction: column; }
.root[data-min] { display: none; }
button, input, select { font: inherit; color: inherit; margin: 0; }
button { cursor: pointer; }
:focus { outline: none; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; border-radius: 3px; }
[hidden] { display: none !important; }

/* Bar */
.bar { height: var(--bar); display: flex; align-items: stretch; gap: 0; border-top: 1px solid var(--line); background: var(--bg); white-space: nowrap; overflow: hidden; }
.brand { border: 0; background: var(--fg); color: var(--bg); padding: 0 12px; font-weight: 600; letter-spacing: 0.01em; display: flex; align-items: center; gap: 6px; flex: none; }
.brand .caret { display: inline-block; width: 0; height: 0; border-left: 4px solid transparent; border-right: 4px solid transparent; border-bottom: 5px solid currentColor; }
.root[data-open] .brand .caret { border-bottom: 0; border-top: 5px solid currentColor; }
.chips { display: flex; align-items: stretch; min-width: 0; overflow-x: auto; scrollbar-width: none; flex: 1; }
.chips::-webkit-scrollbar { display: none; }
.chip { border: 0; border-right: 1px solid var(--line); background: transparent; padding: 0 10px; display: flex; align-items: center; gap: 6px; flex: none; color: var(--fg-2); font-variant-numeric: tabular-nums; }
.chip:hover, .chip[aria-pressed="true"] { background: var(--bg-2); color: var(--fg); }
.chip b { font-weight: 600; color: var(--fg); font-family: var(--mono); font-size: 11.5px; }
.chip .lbl { color: var(--fg-3); }
.chip.ok b { color: var(--ok); }
.chip.warn b { color: var(--warn); }
.chip.bad b { color: var(--bad); }
.chip.bad { background: var(--bad-bg); }
.chip .route { max-width: 320px; overflow: hidden; text-overflow: ellipsis; font-family: var(--mono); font-size: 11.5px; color: var(--fg); }
.tools { display: flex; align-items: stretch; flex: none; border-left: 1px solid var(--line); }
.switch { border: 0; border-right: 1px solid var(--line); background: var(--bg); padding: 0 6px 0 8px; max-width: 300px; font-family: var(--mono); font-size: 11.5px; color: var(--fg-2); }
.icon { border: 0; background: transparent; width: var(--bar); display: grid; place-items: center; color: var(--fg-3); }
.icon:hover { background: var(--bg-2); color: var(--fg); }
.icon svg { width: 14px; height: 14px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; stroke-linejoin: round; }

/* Minimised badge */
.badge { pointer-events: auto; position: absolute; left: 12px; bottom: 12px; border: 1px solid var(--line); background: var(--bg); color: var(--fg); border-radius: 6px; padding: 5px 9px; display: none; align-items: center; gap: 7px; font-family: var(--mono); font-size: 11.5px; box-shadow: 0 2px 10px rgba(15, 20, 30, 0.14); }
.badge[data-side="right"] { left: auto; right: 12px; }
.badge:hover { background: var(--bg-2); border-color: var(--accent); }
.badge[data-show] { display: flex; }
.dot { width: 7px; height: 7px; border-radius: 50%; background: var(--ok); flex: none; }
.dot.warn { background: var(--warn); }
.dot.bad { background: var(--bad); }

/* Panel */
.panel { display: none; flex-direction: column; min-height: 0; position: relative; }
.root[data-open] .panel { display: flex; }
.resize { height: 7px; margin-top: -3px; cursor: ns-resize; position: absolute; top: 0; left: 0; right: 0; z-index: 2; touch-action: none; }
.resize::after { content: ""; position: absolute; left: 0; right: 0; top: 3px; height: 1px; background: transparent; }
.resize:hover::after, .resize:focus-visible::after, .resize[data-drag]::after { background: var(--accent); height: 2px; top: 2px; }
.tabs { display: flex; align-items: stretch; background: var(--bg-2); border-bottom: 1px solid var(--line); overflow-x: auto; scrollbar-width: thin; flex: none; }
.tab { border: 0; border-bottom: 2px solid transparent; background: transparent; padding: 7px 11px 5px; color: var(--fg-2); display: flex; align-items: center; gap: 6px; flex: none; }
.tab:hover { color: var(--fg); }
.tab[aria-selected="true"] { color: var(--fg); border-bottom-color: var(--accent); background: var(--bg); }
.count { font-family: var(--mono); font-size: 10.5px; background: var(--bg-3); color: var(--fg-2); border-radius: 8px; padding: 0 5px; min-width: 16px; text-align: center; line-height: 15px; }
.count.bad { background: var(--bad-bg); color: var(--bad); }
.count.warn { background: var(--warn-bg); color: var(--warn); }
.body { overflow: auto; flex: 1; min-height: 0; background: var(--bg); overscroll-behavior: contain; }
.pad { padding: 10px 12px; }
.empty { color: var(--fg-3); padding: 18px 12px; margin: 0; }
.note { color: var(--fg-3); margin: 0 0 8px; }
h3 { font: 600 11px/1.4 var(--sans); text-transform: uppercase; letter-spacing: 0.05em; color: var(--fg-3); margin: 14px 0 6px; }
h3:first-child { margin-top: 0; }

/* Toolbars and controls */
.toolbar { display: flex; align-items: center; gap: 8px; padding: 6px 12px; border-bottom: 1px solid var(--line); background: var(--bg); position: sticky; top: 0; z-index: 1; flex-wrap: wrap; }
.toolbar .stat { color: var(--fg-2); font-variant-numeric: tabular-nums; }
.toolbar .stat b { font-family: var(--mono); color: var(--fg); font-weight: 600; }
.toolbar .grow { flex: 1; }
.input { border: 1px solid var(--line); background: var(--bg); border-radius: 4px; padding: 3px 7px; min-width: 180px; height: 24px; }
.input:focus-visible { outline-offset: 0; border-color: var(--accent); }
.btn { border: 1px solid var(--line); background: var(--bg); border-radius: 4px; padding: 2px 8px; height: 24px; color: var(--fg-2); white-space: nowrap; }
.btn:hover { background: var(--bg-2); color: var(--fg); }
.btn[aria-pressed="true"] { background: var(--accent-bg); border-color: var(--accent); color: var(--accent); }
.btn.primary { background: var(--accent); border-color: var(--accent); color: var(--bg); }
.btn.primary:hover { filter: brightness(1.08); }
.btn:disabled { opacity: 0.5; cursor: default; }
.check { display: inline-flex; align-items: center; gap: 5px; color: var(--fg-2); }
.tag { display: inline-block; font-family: var(--mono); font-size: 10.5px; line-height: 15px; padding: 0 5px; border-radius: 3px; background: var(--bg-3); color: var(--fg-2); white-space: nowrap; }
.tag.warn { background: var(--warn-bg); color: var(--warn); }
.tag.bad { background: var(--bad-bg); color: var(--bad); }
.tag.ok { color: var(--ok); }
.tag.accent { background: var(--accent-bg); color: var(--accent); }
.mono { font-family: var(--mono); font-size: 11.5px; }
.dim { color: var(--fg-3); }
.num { font-family: var(--mono); font-size: 11.5px; font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }

/* Rows and tables */
.rows { list-style: none; margin: 0; padding: 0; }
.row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 4px 12px; padding: 6px 12px; border-bottom: 1px solid var(--line); align-items: start; }
.row:hover { background: var(--bg-2); }
.row .main { min-width: 0; }
.row .meta { display: flex; align-items: center; gap: 6px; color: var(--fg-3); flex-wrap: wrap; margin-top: 2px; }
.row .side { display: flex; align-items: center; gap: 8px; }
table { border-collapse: collapse; width: 100%; }
.grid th { text-align: left; font-weight: 600; color: var(--fg-3); font-size: 11px; padding: 5px 12px; border-bottom: 1px solid var(--line); background: var(--bg); position: sticky; top: 0; }
.grid td { padding: 5px 12px; border-bottom: 1px solid var(--line); vertical-align: top; }
.grid tr:hover td { background: var(--bg-2); }
.grid tr[data-current] td { background: var(--accent-bg); }
.grid tr[tabindex] { cursor: pointer; }
.kv th { text-align: left; font-weight: 500; color: var(--fg-3); padding: 3px 14px 3px 0; white-space: nowrap; vertical-align: top; width: 1%; font-family: var(--mono); font-size: 11.5px; }
.kv td { padding: 3px 0; font-family: var(--mono); font-size: 11.5px; word-break: break-word; }

/* JSON */
.j-node { display: inline-block; vertical-align: top; }
.j-node > summary { cursor: pointer; color: var(--fg-3); list-style: none; }
.j-node > summary::before { content: "+ "; }
.j-node[open] > summary::before { content: "- "; }
.j-node > summary::-webkit-details-marker { display: none; }
.j-children { padding-left: 14px; border-left: 1px solid var(--line); margin-left: 3px; }
.j-row { font-family: var(--mono); font-size: 11.5px; }
.j-key { color: var(--fg-2); }
.j-string { color: var(--ok); word-break: break-word; }
.j-number { color: var(--accent); }
.j-null { color: var(--fg-3); }
.j-redacted { color: var(--warn); }

/* SQL */
.sql { font-family: var(--mono); font-size: 11.5px; white-space: pre-wrap; word-break: break-word; display: block; }
.q .sql { cursor: pointer; }
.q:not([data-open]) .sql { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; white-space: normal; }
.q-k { color: var(--accent); font-weight: 600; }
.q-s { color: var(--ok); }
.q-n { color: var(--warn); }
.q-p { color: var(--bad); font-weight: 600; }
.q-i { color: var(--fg); }
.q-c { color: var(--fg-3); font-style: italic; }
.q[data-slow] { box-shadow: inset 3px 0 0 var(--warn); }
.q[data-failed] { box-shadow: inset 3px 0 0 var(--bad); background: var(--bad-bg); }
.q .idx { color: var(--fg-3); font-family: var(--mono); font-size: 10.5px; min-width: 22px; }
.q .line { display: flex; gap: 8px; align-items: baseline; }
.q .bindings { margin-top: 5px; font-family: var(--mono); font-size: 11.5px; color: var(--fg-2); }
.q .bindings, .q .meta { margin-left: 30px; }
.meter { width: 64px; height: 4px; background: var(--bg-3); border-radius: 2px; overflow: hidden; flex: none; }
.meter i { display: block; height: 100%; background: var(--accent); min-width: 1px; }
.meter.warn i { background: var(--warn); }
.callout { margin: 8px 12px; padding: 7px 10px; border: 1px solid var(--line); border-left: 3px solid var(--warn); border-radius: 3px; background: var(--warn-bg); }
.callout.bad { border-left-color: var(--bad); background: var(--bad-bg); }
.callout p { margin: 0 0 3px; }

/* Timeline */
.tl { padding: 8px 12px 12px; }
.tl-row { display: grid; grid-template-columns: 200px minmax(0, 1fr) 70px; gap: 10px; align-items: center; height: 20px; }
.tl-row:hover { background: var(--bg-2); }
.tl-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--mono); font-size: 11.5px; }
.tl-track { position: relative; height: 10px; background: var(--bg-2); border-radius: 2px; }
.tl-bar { position: absolute; top: 0; bottom: 0; min-width: 2px; background: var(--accent); border-radius: 2px; }
.tl-bar.g-middleware { background: var(--fg-3); }
.tl-bar.g-query { background: var(--ok); }
.tl-bar.g-render, .tl-bar.g-handler { background: var(--fg-2); }
.tl-bar.slow { background: var(--warn); }
.tl-axis { display: grid; grid-template-columns: 200px minmax(0, 1fr) 70px; gap: 10px; color: var(--fg-3); font-family: var(--mono); font-size: 10.5px; margin-bottom: 4px; }
.tl-axis div:nth-child(2) { display: flex; justify-content: space-between; }

/* Exceptions */
.ex { border-bottom: 1px solid var(--line); padding: 10px 12px; }
.ex-title { font-weight: 600; color: var(--bad); margin: 0 0 2px; font-family: var(--mono); font-size: 12px; word-break: break-word; }
.excerpt { margin: 8px 0; border: 1px solid var(--line); border-radius: 4px; overflow: auto; font-family: var(--mono); font-size: 11.5px; }
.excerpt div { display: grid; grid-template-columns: 44px 1fr; white-space: pre; }
.excerpt div span:first-child { color: var(--fg-3); text-align: right; padding-right: 10px; user-select: none; background: var(--bg-2); }
.excerpt div[data-hit] { background: var(--bad-bg); }
.frames { list-style: none; margin: 6px 0 0; padding: 0; font-family: var(--mono); font-size: 11.5px; }
.frames li { padding: 1px 0; color: var(--fg-3); }
.frames li[data-app] { color: var(--fg); }

/* Sign in as */
.user { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 10px; align-items: center; padding: 7px 12px; border-bottom: 1px solid var(--line); }
.user:hover { background: var(--bg-2); }
.user[data-current] { background: var(--accent-bg); }
.user .name { font-weight: 600; }
.user .sub { color: var(--fg-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.error { color: var(--bad); margin: 8px 12px; }

@media (prefers-reduced-motion: no-preference) {
  .chip, .tab, .btn, .icon { transition: background-color 90ms ease, color 90ms ease; }
}
@media (max-width: 640px) {
  .switch { display: none; }
  .tl-row, .tl-axis { grid-template-columns: 110px minmax(0, 1fr) 60px; }
}
@media print { :host { display: none; } }
`

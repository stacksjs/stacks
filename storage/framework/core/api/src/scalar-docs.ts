/**
 * Interactive Scalar API Reference UI renderer for OpenAPI 3.1 documents.
 *
 * Mount in `StacksRouter` with:
 * ```ts
 * route.get('/docs/api', () => createApiDocsResponse())
 * ```
 */

export type ScalarTheme =
  | 'default'
  | 'alternate'
  | 'moon'
  | 'purple'
  | 'solarized'
  | 'bluePlanet'
  | 'deepSpace'
  | 'saturn'
  | 'kepler'
  | 'elysiajs'
  | 'fastify'
  | 'mars'
  | 'laserwave'
  | 'none'

export interface ScalarDocsOptions {
  /** URL pointing to the OpenAPI JSON/YAML document. Defaults to `'/__openapi.json'`. */
  specUrl?: string
  /** HTML `<title>` and fallback header title. Defaults to `'API Reference'`. */
  title?: string
  /** Scalar theme preset. Defaults to `'default'`. */
  theme?: ScalarTheme | string
  /** Enable dark mode by default. Defaults to `true`. */
  darkMode?: boolean
  /** Custom CDN URL for `@scalar/api-reference`. */
  cdnUrl?: string
  /** Optional inline OpenAPI document for zero-network / offline rendering. */
  spec?: Record<string, unknown>
  /** Optional favicon URL. */
  favicon?: string
  /** Hide schema models section in Scalar UI. Defaults to `false`. */
  hideModels?: boolean
  /** Show left navigation sidebar. Defaults to `true`. */
  showSidebar?: boolean
}

export const DEFAULT_SCALAR_CDN_URL = 'https://cdn.jsdelivr.net/npm/@scalar/api-reference'

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\'', '&#39;')
}

/**
 * Safely serialize data for embedding inside an inline `<script>` tag,
 * neutralizing `</script>`, HTML comments, and JS line separators.
 */
function safeInlineJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

function sanitizeUrl(raw: string): string {
  // Strip ASCII control characters & whitespace before scheme inspection so
  // `java\tscript:` / `\x00javascript:` cannot bypass the check.
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\x00-\x1F\x7F]+/g, '').trim()

  if (
    /^(?:javascript|vbscript|data):/i.test(cleaned)
    || cleaned.startsWith('//')
    || cleaned.startsWith('/\\')
    || cleaned.startsWith('\\')
  ) {
    return '/__openapi.json'
  }

  return cleaned || '/__openapi.json'
}

/**
 * Render a self-contained, XSS-escaped HTML page that boots Scalar API
 * Reference against `specUrl`, with an automatic offline fallback viewer if
 * the CDN bundle cannot be reached.
 */
export function renderScalarDocsHtml(options: ScalarDocsOptions = {}): string {
  const specUrl = sanitizeUrl(options.specUrl ?? '/__openapi.json')
  const title = options.title ?? 'API Reference'
  const theme = options.theme ?? 'default'
  const darkMode = options.darkMode ?? true
  const cdnUrl = sanitizeUrl(options.cdnUrl ?? DEFAULT_SCALAR_CDN_URL)
  const hideModels = options.hideModels ?? false
  const showSidebar = options.showSidebar ?? true

  const scalarConfig: Record<string, unknown> = {
    theme,
    darkMode,
    hideModels,
    showSidebar,
    url: specUrl,
  }

  const escapedTitle = escapeHtml(title)
  const escapedSpecUrl = escapeHtml(specUrl)
  const escapedCdnUrl = escapeHtml(cdnUrl)
  const escapedConfigAttr = escapeHtml(JSON.stringify(scalarConfig))
  const faviconTag = options.favicon
    ? `\n    <link rel="icon" href="${escapeHtml(sanitizeUrl(options.favicon))}" />`
    : ''
  const inlineSpecJson = options.spec ? safeInlineJson(options.spec) : ''

  const bgColor = darkMode ? '#0f1117' : '#ffffff'
  const fgColor = darkMode ? '#e6edf3' : '#1f2328'
  const cardBg = darkMode ? '#161b22' : '#f6f8fa'
  const borderColor = darkMode ? '#30363d' : '#d0d7de'
  const mutedColor = darkMode ? '#8b949e' : '#57606a'

  return `<!doctype html>
<html lang="en" data-theme="${escapeHtml(String(theme))}" data-dark-mode="${darkMode ? 'true' : 'false'}">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapedTitle}</title>${faviconTag}
    <style>
      body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: ${bgColor}; color: ${fgColor}; }
      #stacks-offline-docs { display: none; max-width: 960px; margin: 0 auto; padding: 24px; }
      #stacks-offline-docs.active { display: block; }
      .stacks-doc-header { border-bottom: 1px solid ${borderColor}; padding-bottom: 16px; margin-bottom: 20px; }
      .stacks-doc-meta { color: ${mutedColor}; font-size: 14px; }
      .stacks-op-card { background: ${cardBg}; border: 1px solid ${borderColor}; border-radius: 8px; padding: 14px 16px; margin-bottom: 12px; }
      .stacks-method { display: inline-block; font-weight: 700; font-size: 12px; padding: 2px 8px; border-radius: 4px; text-transform: uppercase; margin-right: 8px; background: #2f81f7; color: #fff; }
      .stacks-path { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 14px; }
      .stacks-summary { margin: 8px 0 0; color: ${mutedColor}; font-size: 13px; }
      pre.stacks-raw { overflow: auto; background: ${cardBg}; border: 1px solid ${borderColor}; padding: 12px; border-radius: 6px; font-size: 12px; }
    </style>
  </head>
  <body>
    <script
      id="api-reference"
      type="application/json"
      data-url="${escapedSpecUrl}"
      data-configuration="${escapedConfigAttr}"
    >${inlineSpecJson}</script>
    <main id="stacks-offline-docs" aria-label="${escapedTitle}">
      <div class="stacks-doc-header">
        <h1>${escapedTitle}</h1>
        <p class="stacks-doc-meta">Offline fallback viewer &middot; OpenAPI spec: <code>${escapedSpecUrl}</code></p>
      </div>
      <div id="stacks-offline-content">Loading OpenAPI specification&hellip;</div>
    </main>
    <script>
      (function () {
        var specUrl = ${safeInlineJson(specUrl)};
        function renderFallback(spec) {
          var root = document.getElementById('stacks-offline-docs');
          var target = document.getElementById('stacks-offline-content');
          if (!root || !target) return;
          root.classList.add('active');
          target.textContent = '';
          if (!spec || typeof spec !== 'object') {
            target.textContent = 'Unable to load OpenAPI specification from ' + specUrl;
            return;
          }
          var paths = spec.paths || {};
          var keys = Object.keys(paths);
          if (keys.length === 0) {
            var empty = document.createElement('p');
            empty.textContent = 'No paths declared in OpenAPI document.';
            target.appendChild(empty);
          } else {
            keys.forEach(function (pathKey) {
              var item = paths[pathKey] || {};
              Object.keys(item).forEach(function (method) {
                var op = item[method];
                if (!op || typeof op !== 'object') return;
                var card = document.createElement('section');
                card.className = 'stacks-op-card';
                var badge = document.createElement('span');
                badge.className = 'stacks-method';
                badge.textContent = method.toUpperCase();
                var pathEl = document.createElement('code');
                pathEl.className = 'stacks-path';
                pathEl.textContent = pathKey;
                card.appendChild(badge);
                card.appendChild(pathEl);
                if (op.summary) {
                  var summary = document.createElement('p');
                  summary.className = 'stacks-summary';
                  summary.textContent = String(op.summary);
                  card.appendChild(summary);
                }
                target.appendChild(card);
              });
            });
          }
          var details = document.createElement('details');
          var sum = document.createElement('summary');
          sum.textContent = 'Raw OpenAPI JSON';
          var pre = document.createElement('pre');
          pre.className = 'stacks-raw';
          pre.textContent = JSON.stringify(spec, null, 2);
          details.appendChild(sum);
          details.appendChild(pre);
          target.appendChild(details);
        }
        window.__stacksRenderOfflineApiDocs = function () {
          var inlineEl = document.getElementById('api-reference');
          if (inlineEl && inlineEl.textContent && inlineEl.textContent.trim()) {
            try { renderFallback(JSON.parse(inlineEl.textContent)); return; } catch (_) {}
          }
          fetch(specUrl)
            .then(function (r) { return r.json(); })
            .then(renderFallback)
            .catch(function () { renderFallback(null); });
        };
      })();
    </script>
    <script src="${escapedCdnUrl}" onerror="window.__stacksRenderOfflineApiDocs && window.__stacksRenderOfflineApiDocs()"></script>
  </body>
</html>
`
}

/**
 * Create a Web Standard `Response` serving the interactive Scalar API docs UI,
 * ready to mount at `/docs/api` in `StacksRouter`.
 */
export function createApiDocsResponse(options: ScalarDocsOptions = {}): Response {
  return new Response(renderScalarDocsHtml(options), {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-cache',
    },
  })
}

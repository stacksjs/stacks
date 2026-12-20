import type { LintConfig } from '@stacksjs/types'
import type { PickierOptions } from 'pickier'

const config: PickierOptions & LintConfig = {
  format: {
    extensions: ['ts', 'js', 'stx', 'json', 'yaml', 'md'],
    indent: 2,
    quotes: 'single',
    semi: false,
  },

  rules: {
    // TypeScript rules
    noDebugger: 'error',
    noConsole: 'off',
  },

  pluginRules: {
    // Disable regexp rules that cause false positives on route definitions
    'regexp/no-unused-capturing-group': 'off',
    'regexp/no-super-linear-backtracking': 'off',
    'regexp/optimal-quantifier-concatenation': 'off',
    // Disable style rules that conflict with common patterns or generated code
    'style/brace-style': 'off',
    'style/max-statements-per-line': 'off',
    'style/quotes': 'off',
    'indent': 'off',
    'quotes': 'off',
    // TypeScript rules
    'ts/no-top-level-await': 'off',
    // Console is intentional in this codebase
    'no-console': 'off',
    // Markdown rules — docs are authored prose, not code
    'markdown/heading-increment': 'off',
    'markdown/no-empty-links': 'off',
    'markdown/link-image-style': 'off',
    'markdown/single-title': 'off',
    'markdown/no-multiple-blanks': 'off',
    'markdown/no-reversed-links': 'off',
    'markdown/no-emphasis-as-heading': 'off',
    'markdown/fenced-code-language': 'off',
    'markdown/descriptive-link-text': 'off',
    'markdown/table-column-count': 'off',
    'markdown/no-duplicate-heading': 'off',
    'markdown/heading-style': 'off',
    'markdown/blanks-around-headings': 'off',
    'markdown/no-bare-urls': 'off',
    'markdown/reference-links-images': 'off',
    'markdown/link-image-reference-definitions': 'off',
    'markdown/code-fence-style': 'off',
    'markdown/blanks-around-fences': 'off',
    'markdown/blanks-around-lists': 'off',
    'markdown/blanks-around-tables': 'off',
    'markdown/ul-style': 'off',
    'markdown/ul-indent': 'off',
    'markdown/ol-prefix': 'off',
    'markdown/list-indent': 'off',
    // Blog posts link to anchors rendered by surrounding STX partials (e.g. `#subscribe`).
    'markdown/link-fragments': 'off',
    // publint rules — workspace packages build dist/ on demand, so these
    // checks generate noise on a fresh checkout. Re-enable when shipping.
    'publint/file-does-not-exist': 'off',
    'publint/exports-types-should-be-first': 'off',
    'publint/use-type': 'off',
    'publint/has-module-but-no-exports': 'off',
    'publint/exports-missing-root-entrypoint': 'off',
    'publint/file-invalid-format': 'off',
    'publint/bin-file-not-executable': 'off',
    'publint/module-should-be-esm': 'off',
    // We use string concat readably in some places — preserve dev intent.
    'general/prefer-template': 'off',
    'pickier/prefer-template': 'off',
    // The buddy plugin shell deliberately uses `eval "$cmd"` to pass arbitrary
    // user-typed sub-commands through to bun. Block it project-wide rather
    // than scattering per-file disables.
    'shell/no-eval': 'off',
    // STX component & template rules — enforce clean multi-line formatting with
    // one attribute/option per line on elements and components by default.
    'stx/padding-line-between-blocks': 'warn',
    'stx/element-newline': 'warn',
    'stx/no-spaces-around-equal-signs-in-attribute': 'warn',
    'stx/no-multi-spaces': 'warn',
    'stx/attribute-quotes': 'warn',
    'stx/max-attributes-per-line': ['warn', { singleline: 1, multiline: 1 }],
    'stx/first-attribute-linebreak': 'warn',
    'stx/html-closing-bracket-newline': 'warn',
    'stx/html-closing-bracket-spacing': 'warn',
    'stx/html-self-closing': 'warn',
    'stx/mustache-interpolation-spacing': 'warn',
    'stx/no-useless-mustaches': 'warn',
    'stx/no-duplicate-class': 'warn',
    'stx/html-comment-content-spacing': 'warn',
    'stx/no-trailing-spaces': 'warn',
    'stx/no-multiple-empty-lines': 'warn',
    'stx/no-empty-attribute': 'warn',
    'stx/prefer-shorthand-boolean-attribute': 'warn',
    'stx/consistent-directive-style': 'warn',
    'stx/html-indent': 'warn',
    'stx/require-for-key': 'warn',
    'stx/no-duplicate-attributes': 'error',
    'stx/no-duplicate-id': 'error',
    'stx/no-unclosed-tags': 'error',
    'stx/no-void-element-children': 'error',
    'stx/no-script-url': 'error',
    'stx/valid-else': 'error',
    'stx/no-dupe-else-if': 'error',
    'stx/no-use-if-with-for': 'warn',
    'stx/no-empty-block': 'warn',
    'stx/no-empty-heading': 'warn',
    'stx/no-deprecated-html-tags': 'warn',
    'stx/component-name-casing': 'warn',
    'stx/no-lone-template': 'warn',
    'stx/no-textarea-mustache': 'warn',
    'stx/prefer-button-type': 'warn',
    'stx/no-target-blank': 'warn',
    'stx/require-img-alt': 'warn',
    'stx/require-iframe-title': 'warn',
    'stx/no-redundant-roles': 'warn',
    'stx/no-aria-hidden-on-focusable': 'error',
    'stx/no-nested-interactive': 'error',
    'stx/no-positive-tabindex': 'warn',
    'stx/script-no-var': 'error',
    'stx/script-prefer-const': 'warn',
    'stx/script-quotes': 'warn',
    'stx/script-sort-imports': 'warn',
    'stx/script-imports': 'error',
    'stx/no-unused-script-imports': 'warn',
    // CSS stylesheet rules
    'css/no-trailing-spaces': 'warn',
    'css/color-hex-case': 'warn',
    'css/zero-unit': 'warn',
    'css/no-invalid-hex': 'error',
    'css/no-empty-blocks': 'warn',
    'css/no-duplicate-properties': 'warn',
    'css/no-duplicate-selectors': 'warn',
    // JSON & JSONC structural validation
    'json/no-trailing-comma': 'error',
    'json/no-comments': 'error',
    'json/no-duplicate-keys': 'error',
    'json/valid-json': 'error',
    // YAML structural validation
    'yaml/no-tabs': 'error',
    'yaml/no-trailing-spaces': 'warn',
    'yaml/no-duplicate-keys': 'error',
    'yaml/valid-yaml': 'error',
    // Model-driven migrations — define schemas in ./app/models and generate migrations via buddy
    'pickier/no-handrolled-migrations': ['error', { allowDataMigrations: true }],
    // Declarative routes & idiomatic Actions — 1 route per line, auto-extracts inline handlers on --fix
    'pickier/no-inline-route-handlers': 'error',
    'pickier/stacks-route-hygiene': 'warn',
    // Logical blank-line spacing around control-flow blocks, early-exit guards, and multi-line route groups
    'style/padding-line-between-statements': 'warn',
  },

  ignores: [
    '**/fixtures/**',
    '**/coverage/**',
    '**/temp/**',
    // Build caches and vendored deps — never user-editable source
    '**/cache/**',
    '**/storage/framework/cache/**',
    '**/storage/framework/auto-imports/**',
    '**/storage/framework/frontend-dist/**',
    '**/storage/framework/desktop/**',
    '**/storage/framework/mobile/**',
    '**/storage/framework/server/storage/**',
    '**/.bunpress/**',
    '**/docs/deps/**',
    // Generated scaffolds copied into pantry — out of project control
    '**/pantry/**',
  ],

  /**
   * stx conformance checks behind `buddy lint --stx`.
   *
   * The baselines are a ratchet. A number is a DEBT, not a target: going above
   * one fails, and dropping below one is reported too, so a cleared violation
   * has to be recorded rather than quietly banked. Every non-zero entry names
   * what clears it.
   */
  stx: {
    baselines: {
      // Held at zero - each of these breaks a page or silently drops content.
      'comment-landmine': 0,
      'dist-component-error': 0,
      'dist-layout-published': 0,
      'dist-path-leak': 0,
      'script-tag-balance': 0,
      'strict-lint': 0,
      'unmanaged-timer': 0,

      // config/ui.ts sets none of strict/root/pagesDir. Pinning root+pagesDir
      // changes how stx resolves topology, so it wants its own dev+build pass
      // rather than being swept in with a lint change.
      'stx-config-keys': 3,

      // The marketing and desktop shells still own their DOCTYPE. Blocked on
      // stacksjs/stx#1798 (generateDocumentShell htmlAttrs) - without it,
      // removing the shell drops the class the landing-page tokens are scoped to.
      'doctype-no-nolayout': 5,

      // Two templates still carry a <style> block; the destination is
      // config/css.ts preflights.
      'style-block': 2,

      // coming-soon.stx and index.stx are still imperative.
      'dom-guard': 3,

      // Mostly the desktop demo components, plus pre-hydration display:none
      // whose sanctioned form is a :class with literal branches.
      'inline-style-attr': 49,

      // One unrouted <a href="/"> left (index.stx's brand link). Anchors
      // carrying data-stx-link or data-no-router are not counted: both already
      // declare what they are.
      'plain-internal-anchor': 1,
    },
  },
}

export default config

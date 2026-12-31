import { Window } from 'very-happy-dom'

export type A11yRuleId =
  | 'img-alt'
  | 'label'
  | 'html-has-lang'
  | 'document-title'
  | 'landmark-main'
  | 'heading-order'
  | 'duplicate-id'
  | 'button-name'
  | 'link-name'

export type A11yLevel = 'A' | 'AA'

export type A11yImpact = 'minor' | 'moderate' | 'serious' | 'critical'

export interface A11yViolation {
  rule: A11yRuleId
  level: A11yLevel
  impact: A11yImpact
  message: string
  selector: string
  html: string
}

export interface A11yAuditOptions {
  /** Rule IDs to skip during the audit. */
  ignoreRules?: readonly A11yRuleId[]
  /** Highest WCAG conformance level to check (`'A'` or `'AA'`). Defaults to `'AA'`. */
  level?: A11yLevel
}

export interface A11yAuditResult {
  passed: boolean
  violations: A11yViolation[]
  checkedRules: A11yRuleId[]
}

interface DocumentScopeFlags {
  hasHtml: boolean
  hasHead: boolean
  hasBody: boolean
}

const RULE_LEVELS: Record<A11yRuleId, A11yLevel> = {
  'img-alt': 'A',
  'label': 'A',
  'html-has-lang': 'A',
  'document-title': 'A',
  'landmark-main': 'AA',
  'heading-order': 'AA',
  'duplicate-id': 'A',
  'button-name': 'A',
  'link-name': 'A',
}

export const ALL_A11Y_RULES: readonly A11yRuleId[] = [
  'img-alt',
  'label',
  'html-has-lang',
  'document-title',
  'landmark-main',
  'heading-order',
  'duplicate-id',
  'button-name',
  'link-name',
]

function resolveActiveRules(options: A11yAuditOptions = {}): A11yRuleId[] {
  const maxLevel: A11yLevel = options.level ?? 'AA'
  const ignored = new Set<A11yRuleId>(options.ignoreRules ?? [])
  return ALL_A11Y_RULES.filter((rule) => {
    if (ignored.has(rule)) return false
    if (maxLevel === 'A' && RULE_LEVELS[rule] === 'AA') return false

    return true
  })
}

/**
 * Self-contained DOM accessibility evaluator executed either directly inside a
 * browser via CDP (`driver.evaluate`) or against a `very-happy-dom` document.
 *
 * Intentionally avoids external closures so `Function.prototype.toString()`
 * produces a standalone browser-safe script.
 */
function evaluateDocumentAccessibility(
  doc: Document,
  activeRules: A11yRuleId[],
  flags: DocumentScopeFlags,
): A11yAuditResult {
  const enabled = new Set<A11yRuleId>(activeRules)
  const violations: A11yViolation[] = []

  const toSnippet = (el: Element | null): string => {
    if (!el) return ''

    const raw = (el.outerHTML || `<${el.tagName.toLowerCase()}>`).replace(/\s+/g, ' ').trim()
    return raw.length > 160 ? `${raw.slice(0, 157)}...` : raw
  }

  const toSelector = (el: Element): string => {
    const tag = el.tagName.toLowerCase()
    const id = el.getAttribute('id')?.trim()
    if (id) return `${tag}#${id}`

    const name = el.getAttribute('name')?.trim()
    if (name) return `${tag}[name="${name}"]`

    const cls = (el.getAttribute('class') || '').trim().split(/\s+/).filter(Boolean).slice(0, 2)
    if (cls.length > 0) return `${tag}.${cls.join('.')}`

    return tag
  }

  // Attributes a stylesheet in the page hides outright, such as the `[x-cloak]`
  // rule stx ships so loop templates and false branches do not paint before
  // hydration (`[v-cloak]` in Vue). An element carrying one is not rendered, so
  // it is not in the accessibility tree either. A selector list or anything
  // more specific than a bare attribute is left alone: this is not a CSS engine.
  const hidingAttributes = new Set<string>()
  const styles = doc.querySelectorAll('style')

  for (let i = 0; i < styles.length; i++) {
    const css = (styles[i]?.textContent || '').replace(/\/\*[\s\S]*?\*\//g, '')

    for (const block of css.split('}')) {
      const open = block.indexOf('{')
      if (open < 0) continue

      const attribute = /^\[([\w:-]+)\]$/.exec(block.slice(0, open).trim())
      if (attribute && /(?:^|;)\s*display\s*:\s*none\b/i.test(block.slice(open + 1)))
        hidingAttributes.add(attribute[1]!.toLowerCase())
    }
  }

  /**
   * Whether assistive tech can reach `el`: not when it or an ancestor is
   * aria-hidden, `hidden`, `inert`, styled `display:none` / `visibility:hidden`
   * inline, or carries an attribute the page's own stylesheet hides.
   */
  const isHiddenFromAssistiveTech = (el: Element): boolean => {
    let cur: Element | null = el

    while (cur) {
      if ((cur.getAttribute('aria-hidden') || '').trim().toLowerCase() === 'true') return true
      if (cur.hasAttribute('hidden') || cur.hasAttribute('inert')) return true

      const style = (cur.getAttribute('style') || '').toLowerCase()
      if (/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/.test(style)) return true

      for (const attribute of hidingAttributes) {
        if (cur.hasAttribute(attribute)) return true
      }

      cur = cur.parentElement
    }

    return false
  }

  const resolveAriaLabelledByText = (el: Element): string => {
    const raw = (el.getAttribute('aria-labelledby') || '').trim()
    if (!raw) return ''

    const ids = raw.split(/\s+/).filter(Boolean)
    const parts: string[] = []

    for (const id of ids) {
      const target = doc.getElementById(id)
      const text = (target?.textContent || '').trim()
      if (text) parts.push(text)
    }

    return parts.join(' ').trim()
  }

  const accessibleName = (el: Element): string => {
    const ariaLabel = (el.getAttribute('aria-label') || '').trim()
    if (ariaLabel) return ariaLabel

    const labelledBy = resolveAriaLabelledByText(el)
    if (labelledBy) return labelledBy

    const text = (el.textContent || '').trim()
    if (text) return text

    const imgs = el.querySelectorAll('img[alt]')

    for (let i = 0; i < imgs.length; i++) {
      const alt = (imgs[i]?.getAttribute('alt') || '').trim()
      if (alt) return alt
    }

    const svgTitles = el.querySelectorAll('svg title')

    for (let i = 0; i < svgTitles.length; i++) {
      const titleText = (svgTitles[i]?.textContent || '').trim()
      if (titleText) return titleText
    }

    return ''
  }

  // 1. img-alt
  if (enabled.has('img-alt')) {
    const imgs = doc.querySelectorAll('img')

    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i]!
      if (isHiddenFromAssistiveTech(img)) continue

      const role = (img.getAttribute('role') || '').trim().toLowerCase()
      if (role === 'presentation' || role === 'none') continue

      if (!img.hasAttribute('alt')) {
        violations.push({
          rule: 'img-alt',
          level: 'A',
          impact: 'critical',
          message: 'Image element is missing an alt attribute.',
          selector: toSelector(img),
          html: toSnippet(img),
        })
      }
    }
  }

  // 2. label
  if (enabled.has('label')) {
    const excludedInputTypes = new Set(['hidden', 'submit', 'button', 'reset', 'image'])
    const controls = doc.querySelectorAll('input, select, textarea')
    const labels = doc.querySelectorAll('label[for]')
    const labelForText = new Map<string, string>()

    for (let i = 0; i < labels.length; i++) {
      const label = labels[i]!
      const forId = (label.getAttribute('for') || '').trim()
      const text = (label.textContent || '').trim()
      if (forId && text) labelForText.set(forId, text)
    }

    for (let i = 0; i < controls.length; i++) {
      const control = controls[i]!
      if (isHiddenFromAssistiveTech(control)) continue

      if (control.tagName.toLowerCase() === 'input') {
        const type = (control.getAttribute('type') || 'text').trim().toLowerCase()
        if (excludedInputTypes.has(type)) continue
      }

      const ariaLabel = (control.getAttribute('aria-label') || '').trim()
      const labelledBy = resolveAriaLabelledByText(control)
      const id = (control.getAttribute('id') || '').trim()
      const hasForLabel = Boolean(id && labelForText.has(id))
      const wrappingLabel = typeof control.closest === 'function' ? control.closest('label') : null
      const hasWrappingLabel = Boolean(wrappingLabel && (wrappingLabel.textContent || '').trim().length > 0)

      if (!ariaLabel && !labelledBy && !hasForLabel && !hasWrappingLabel) {
        violations.push({
          rule: 'label',
          level: 'A',
          impact: 'critical',
          message: `Form control <${control.tagName.toLowerCase()}> is missing an associated label, aria-label, or aria-labelledby.`,
          selector: toSelector(control),
          html: toSnippet(control),
        })
      }
    }
  }

  // 3. html-has-lang
  if (enabled.has('html-has-lang') && flags.hasHtml) {
    const htmlEl = doc.documentElement
    const lang = (htmlEl?.getAttribute('lang') || '').trim()

    if (!lang) {
      violations.push({
        rule: 'html-has-lang',
        level: 'A',
        impact: 'serious',
        message: 'Document <html> element must have a non-empty lang attribute.',
        selector: 'html',
        html: htmlEl ? `<html>` : '',
      })
    }
  }

  // 4. document-title
  if (enabled.has('document-title') && flags.hasHead) {
    const titleEl = doc.querySelector('title')
    const titleText = (titleEl?.textContent || '').trim()

    if (!titleText) {
      violations.push({
        rule: 'document-title',
        level: 'A',
        impact: 'serious',
        message: 'Document must contain a non-empty <title> element.',
        selector: 'head > title',
        html: titleEl ? toSnippet(titleEl) : '<head></head>',
      })
    }
  }

  // 5. landmark-main
  if (enabled.has('landmark-main') && flags.hasBody) {
    const mainLandmark = doc.querySelector('main, [role="main"]')

    if (!mainLandmark) {
      violations.push({
        rule: 'landmark-main',
        level: 'AA',
        impact: 'moderate',
        message: 'Document must contain a <main> landmark or an element with role="main".',
        selector: 'body',
        html: '<body>',
      })
    }
  }

  // 6. heading-order
  if (enabled.has('heading-order')) {
    const headings = doc.querySelectorAll('h1, h2, h3, h4, h5, h6')
    let previousLevel = 0

    for (let i = 0; i < headings.length; i++) {
      const heading = headings[i]!
      if (isHiddenFromAssistiveTech(heading)) continue

      const level = Number(heading.tagName.slice(1))

      if (previousLevel > 0 && level > previousLevel + 1) {
        violations.push({
          rule: 'heading-order',
          level: 'AA',
          impact: 'moderate',
          message: `Heading level skipped from <h${previousLevel}> to <h${level}>.`,
          selector: toSelector(heading),
          html: toSnippet(heading),
        })
      }

      previousLevel = level
    }
  }

  // 7. duplicate-id
  if (enabled.has('duplicate-id')) {
    const withId = doc.querySelectorAll('[id]')
    const seen = new Map<string, Element>()
    const reported = new Set<string>()

    for (let i = 0; i < withId.length; i++) {
      const el = withId[i]!
      const id = (el.getAttribute('id') || '').trim()
      if (!id) continue

      if (seen.has(id) && !reported.has(id)) {
        reported.add(id)
        violations.push({
          rule: 'duplicate-id',
          level: 'A',
          impact: 'serious',
          message: `Duplicate id attribute value "${id}" found in document.`,
          selector: toSelector(el),
          html: toSnippet(el),
        })
      }
      else {
        seen.set(id, el)
      }
    }
  }

  // 8. button-name
  if (enabled.has('button-name')) {
    const buttons = doc.querySelectorAll('button')

    for (let i = 0; i < buttons.length; i++) {
      const btn = buttons[i]!
      if (isHiddenFromAssistiveTech(btn)) continue

      if (!accessibleName(btn)) {
        violations.push({
          rule: 'button-name',
          level: 'A',
          impact: 'critical',
          message: 'Button element must have discernible text, aria-label, aria-labelledby, or image alt text.',
          selector: toSelector(btn),
          html: toSnippet(btn),
        })
      }
    }
  }

  // 9. link-name
  if (enabled.has('link-name')) {
    const links = doc.querySelectorAll('a[href]')

    for (let i = 0; i < links.length; i++) {
      const link = links[i]!
      if (isHiddenFromAssistiveTech(link)) continue

      if (!accessibleName(link)) {
        violations.push({
          rule: 'link-name',
          level: 'A',
          impact: 'serious',
          message: 'Link element (<a href>) must have discernible text, aria-label, aria-labelledby, or image alt text.',
          selector: toSelector(link),
          html: toSnippet(link),
        })
      }
    }
  }

  return {
    passed: violations.length === 0,
    violations,
    checkedRules: activeRules,
  }
}

/**
 * Audit a static HTML string (full document or component fragment) against
 * high-signal WCAG 2.1 Level A / AA accessibility rules.
 */
export function auditHtmlAccessibility(html: string, options: A11yAuditOptions = {}): A11yAuditResult {
  const activeRules = resolveActiveRules(options)
  const flags: DocumentScopeFlags = {
    hasHtml: /<html[\s>]/i.test(html),
    hasHead: /<(?:html|head)[\s>]/i.test(html),
    hasBody: /<body[\s>]/i.test(html),
  }

  const win = new Window()

  try {
    win.document.write(html)
    return evaluateDocumentAccessibility(
      win.document as unknown as Document,
      activeRules,
      flags,
    )
  }
  finally {
    if (typeof (win as { close?: () => void }).close === 'function') {
      ;(win as { close: () => void }).close()
    }
  }
}

/**
 * Generate a self-contained browser script string suitable for
 * `driver.evaluate<A11yAuditResult>(auditDomAccessibilityScript(options))`.
 */
export function auditDomAccessibilityScript(options: A11yAuditOptions = {}): string {
  const activeRules = resolveActiveRules(options)
  return `((${evaluateDocumentAccessibility.toString()})(document, ${JSON.stringify(activeRules)}, { hasHtml: Boolean(document.documentElement), hasHead: Boolean(document.head || document.documentElement), hasBody: Boolean(document.body) }))`
}

/** Format accessibility violations into a concise, actionable error message. */
export function formatA11yViolations(violations: readonly A11yViolation[]): string {
  if (violations.length === 0) return 'No accessibility violations found.'

  const lines = violations.map((v, idx) =>
    `  ${idx + 1}. [${v.rule}] (WCAG ${v.level}, ${v.impact}) ${v.message}\n     Selector: ${v.selector}\n     HTML:     ${v.html}`,
  )
  return `Found ${violations.length} accessibility violation${violations.length === 1 ? '' : 's'}:\n${lines.join('\n')}`
}

/**
 * The few DOM helpers the bar is built from. No framework: the bar runs on
 * somebody else's page and must not care what that page loaded.
 */

export type Child = Node | string | number | null | undefined | false | Child[]

type Props = Record<string, unknown> | null | undefined

/**
 * Wrap a handler so nothing it throws reaches the host page. The bar is a
 * guest: its bugs are its own, and never an uncaught error in the app's
 * console that a developer then chases through their own code.
 */
export function safe<A extends unknown[]>(fn: (...args: A) => unknown): (...args: A) => void {
  return (...args: A): void => {
    try {
      const result = fn(...args)
      if (result instanceof Promise)
        result.catch(() => {})
    }
    catch { /* contained on purpose */ }
  }
}

function append(parent: Node, child: Child): void {
  if (child === null || child === undefined || child === false)
    return

  if (Array.isArray(child)) {
    for (const item of child)
      append(parent, item)
    return
  }

  parent.appendChild(child instanceof Node ? child : document.createTextNode(String(child)))
}

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Props, ...children: Child[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag)

  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === null || value === undefined || value === false)
        continue

      if (key === 'class')
        element.className = String(value)
      else if (key.startsWith('on') && typeof value === 'function')
        element.addEventListener(key.slice(2).toLowerCase(), safe(value as (event: Event) => unknown))
      else if (key === 'value' && 'value' in element)
        (element as unknown as { value: string }).value = String(value)
      else if (value === true)
        element.setAttribute(key, '')
      else
        element.setAttribute(key, String(value))
    }
  }

  for (const child of children)
    append(element, child)
  return element
}

export function clear(element: Element): void {
  while (element.firstChild)
    element.removeChild(element.firstChild)
}

export function ms(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value))
    return '-'
  if (value >= 1000)
    return `${(value / 1000).toFixed(2)}s`
  if (value >= 100)
    return `${Math.round(value)}ms`
  if (value >= 10)
    return `${value.toFixed(1)}ms`

  return `${value.toFixed(2)}ms`
}

export function bytes(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value))
    return '-'
  if (value >= 1048576)
    return `${(value / 1048576).toFixed(1)}MB`
  if (value >= 1024)
    return `${(value / 1024).toFixed(1)}KB`

  return `${value}B`
}

export function plural(count: number, one: string, many: string = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`
}

/** A collapsible view of any JSON value, dense enough to scan. */
export function tree(value: unknown, depth: number = 0): HTMLElement {
  if (value === null || value === undefined)
    return h('span', { class: 'j-null' }, 'null')
  if (typeof value === 'string')
    return h('span', { class: value === '[redacted]' ? 'j-redacted' : 'j-string' }, value === '[redacted]' ? value : JSON.stringify(value))
  if (typeof value === 'number' || typeof value === 'boolean')
    return h('span', { class: 'j-number' }, String(value))
  if (typeof value !== 'object')
    return h('span', null, String(value))

  const entries: Array<[string, unknown]> = Array.isArray(value)
    ? value.map((item, index) => [String(index), item] as [string, unknown])
    : Object.entries(value as Record<string, unknown>)
  if (entries.length === 0)
    return h('span', { class: 'j-null' }, Array.isArray(value) ? '[]' : '{}')

  const summary = Array.isArray(value) ? `Array(${entries.length})` : `{${entries.length}}`
  const details = h('details', { class: 'j-node', open: depth < 1 },
    h('summary', null, summary),
    h('div', { class: 'j-children' }, entries.map(([key, item]) =>
      h('div', { class: 'j-row' }, h('span', { class: 'j-key' }, `${key}: `), tree(item, depth + 1)),
    )),
  )
  return details
}

/** A two-column table of names and values. */
export function keyValues(rows: Array<[string, unknown]>): HTMLElement {
  return h('table', { class: 'kv' }, h('tbody', null, rows
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => h('tr', null,
      h('th', { scope: 'row' }, key),
      h('td', null, value instanceof Node ? value : typeof value === 'object' && value !== null ? tree(value) : String(value ?? '-')),
    ))))
}

export function empty(message: string): HTMLElement {
  return h('p', { class: 'empty' }, message)
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  }
  catch {
    return false
  }
}

/** A button that copies `text()` and says so for a moment. */
export function copyButton(text: () => string, label: string = 'Copy'): HTMLButtonElement {
  const button = h('button', { class: 'btn', type: 'button' }, label)
  button.addEventListener('click', safe(async (event: Event) => {
    event.stopPropagation()
    const done = await copyText(text())
    button.textContent = done ? 'Copied' : 'Copy failed'
    setTimeout(() => { button.textContent = label }, 1200)
  }))
  return button
}

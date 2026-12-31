import { describe, expect, test } from 'bun:test'
import { dashboardSource } from './dashboard-source'
import { resolve } from 'node:path'

/**
 * What a record's edit page says when Save changes is clicked.
 *
 * Saving with nothing changed returned to the list in silence, which read as
 * the click doing nothing; a save with no changes now says so rather than
 * claiming a success it did not have. The toasts stack in the top right,
 * below the sticky workspace bar so its controls stay accessible. On a phone
 * the top right is the page title, so there they stack along the bottom.
 */
const layout = dashboardSource(resolve('storage/framework/defaults/views/dashboard/layouts/default.stx'), 'utf8')
const edit = dashboardSource(resolve('storage/framework/defaults/resources/components/Dashboard/Models/ModelRecordEdit.stx'), 'utf8')

describe('feedback after Save changes', () => {
  test('the dashboard\'s toasts stack in the top right on a desktop', () => {
    // The host is what is placed. Inside it the toasts are two lists, one
    // announced at once (errors and warnings) and one when the reader is idle.
    const host = layout.match(/<div ref="dashboardToastHost"[^>]*\bclass="([^"]*)"[^>]*>([\s\S]*?)\n  <\/div>/)
    expect(host).not.toBeNull()
    const classes = host![1]!.split(/\s+/)
    expect(classes).toEqual(expect.arrayContaining(['fixed', 'right-4']))
    // Below the desktop bar (h-11). A phone's place is in the theme stylesheet.
    expect(classes.filter(name => /^(?:\w+:)?(?:left|top)-/.test(name))).toEqual(['lg:top-14'])
    // Every toast the layout draws is in that host, and neither list places itself.
    const lists = [...layout.matchAll(/<div aria-live="(assertive|polite)"[^>]*\bclass="([^"]*)"[^>]*>\s*<div\s+:for="toast in toasts\(\)\.filter\(/g)]
    expect(lists.map(list => list[1])).toEqual(['assertive', 'polite'])
    expect(layout.match(/:for="toast in toasts\b/g)?.length).toBe(2)
    expect(host![2]!.match(/:for="toast in toasts\b/g)?.length).toBe(2)
    for (const list of lists)
      expect(list[2]!.split(/\s+/).filter(name => /^(?:fixed|absolute|(?:left|right|top|bottom|inset)-)/.test(name))).toEqual([])
  })

  test('on a phone they stack along the bottom, off the page title and a dialog\'s buttons', () => {
    const theme = dashboardSource(resolve('storage/framework/defaults/styles/dashboard-theme.css'), 'utf8')
    // The layout attribute outranks the host's own `inset-auto`, which reset `bottom` when it was left out.
    const phone = theme.match(/@media \(max-width: 1023px\) \{\s*html\[data-dashboard-layout\] \[data-dashboard-toasts\] \{([^}]*)\}\s*html\[data-dashboard-layout\]:has\(dialog\[open\]\) \[data-dashboard-toasts\] \{([^}]*)\}/)
    expect(layout).toContain('popover="manual" data-dashboard-toasts')
    expect(phone?.[1]).toMatch(/^\s*bottom: calc\(1rem \+ env\(safe-area-inset-bottom, 0px\)\);\s*$/)
    expect(phone?.[2]).toMatch(/top: 4rem;\s*bottom: auto;/)
  })

  test('a toast that arrives over an open dialog is lifted above it', () => {
    const start = layout.indexOf('let shownToasts = 0')
    const lift = layout.slice(start, layout.indexOf('onMount(() => {', start))
    expect(lift).toContain(`if (added && host.matches(':popover-open') && host.ownerDocument.querySelector('dialog[open]'))\n        host.hidePopover?.()`)
    expect(lift.indexOf('host.hidePopover?.()')).toBeLessThan(lift.indexOf('host.showPopover()'))
  })

  test('a save with nothing changed says so before returning', () => {
    const save = edit.slice(edit.indexOf('async function save()'), edit.indexOf('/** The record and its rows in one request'))
    const unchanged = save.slice(save.indexOf('if (Object.keys(fields).length === 0 && related.length === 0) {'), save.indexOf('saving.set(true)'))
    expect(unchanged).toMatch(/pushToast\('info', 'No changes to save'/)
    expect(unchanged.indexOf('pushToast(')).toBeLessThan(unchanged.indexOf('navigate(returnHref())'))
  })

  test('a save that wrote something still reports its success', () => {
    expect(edit).toContain("pushToast('success', `${current.modelName} ${recordId()} updated`)")
    expect(edit).toContain("pushToast('success', `${current.modelName} ${recordId()} saved`")
  })
})

import { describe, expect, test } from 'bun:test'
import { Window } from 'very-happy-dom'
import { expandSidebarRow } from '../../storage/framework/defaults/views/dashboard/composables/dashboard-sidebar-hosts'

function sidebar() {
  const { document } = new Window() as unknown as { document: Document }
  document.body.innerHTML = `<div data-stx-sidebar>
    <div data-sidebar-row data-item-id="jobs" data-expanded="false">
      <a href="/jobs"><span data-sidebar-disclosure></span></a>
    </div>
  </div>`
  // The browser follows a link when nothing on the way up held it.
  const followed: string[] = []
  document.addEventListener('click', (event) => {
    if (!event.defaultPrevented)
      followed.push('/jobs')
  })
  return { pane: document.querySelector<HTMLElement>('[data-stx-sidebar]')!, row: document.querySelector<HTMLElement>('[data-sidebar-row]')!, followed }
}

describe('opening the row a nested page sits under', () => {
  test('does not follow the row link while the Sidebar is still mounting', () => {
    const { row, followed } = sidebar()
    expandSidebarRow(row)
    expect(followed).toEqual([])
    expect(row.dataset.expanded).toBe('true')
  })

  test('leaves the toggle to the Sidebar once it answers clicks', () => {
    const { pane, row, followed } = sidebar()
    let toggles = 0
    pane.addEventListener('click', (event) => {
      event.preventDefault()
      toggles += 1
      row.dataset.expanded = String(row.dataset.expanded !== 'true')
    })
    expandSidebarRow(row)
    expandSidebarRow(row)
    expect(toggles).toBe(1)
    expect(row.dataset.expanded).toBe('true')
    expect(followed).toEqual([])
  })

  test('a person clicking the row afterwards still gets its page', () => {
    const { row, followed } = sidebar()
    expandSidebarRow(row)
    row.querySelector('a')!.click()
    expect(followed).toEqual(['/jobs'])
  })
})
